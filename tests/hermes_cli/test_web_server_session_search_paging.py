"""GET /api/sessions/search with ``offset``: every match of the whole history is reachable, each chat once.

Real state.db through the real route handler, so the lanes, lineage collapse and SQL paging are exercised together.
"""
import asyncio

import pytest

import hermes_cli.web_routers.sessions as _rt_sessions
import hermes_cli.web_server_sessions as _web_server_sessions
from persistence.conversation.lineage import CompressionChild
from persistence.conversation.messages import NewMessage
from persistence_assembly import open_persistence, profile_scope
from tests.fixtures.storage_seed import seed_messages, seed_session

HITS = 520


def _say(text):
    return {"role": "user", "content": text}


@pytest.fixture
def homes(tmp_path, monkeypatch):
    """``{profile: open store}``, with the endpoint reading each profile's own state.db."""
    paths = {name: tmp_path / name for name in ("default", "worker")}
    for path in paths.values():
        path.mkdir()
    monkeypatch.setattr(_rt_sessions, "_cron_profile_home", lambda profile: (profile, paths[profile]))
    for module in (_rt_sessions, _web_server_sessions):
        monkeypatch.setattr(module, "_session_db_path_for_profile",
                            lambda profile: paths[profile or "default"] / "state.db")
    with open_persistence(profile_scope(home=paths["default"])) as default, \
            open_persistence(profile_scope(home=paths["worker"])) as worker:
        yield {"default": default, "worker": worker}


def _search(q, **params):
    return asyncio.run(_rt_sessions.search_sessions(q=q, **{"profile": "default", **params}))


def _pages(q, limit, **params):
    """Every page until the endpoint says there is no more."""
    pages, offset = [], 0
    while True:
        page = _search(q, limit=limit, offset=offset, **params)
        pages.append(page["results"])
        offset += len(page["results"])
        if not page["has_more"]:
            return pages
        assert page["results"], "a page that promises more must advance"


def _ids(pages):
    return [row["session_id"] for page in pages for row in page]


def test_pages_reach_every_match_once_across_lineages_and_lanes(homes):
    store = homes["default"]
    for n in range(HITS):
        seed_session(store, f"content-{n}", "desktop")
        seed_messages(store, f"content-{n}", _say(f"comet note {n}"))
    # One chat with more hits than a page over-fetches, continued on a second id that matches too.
    seed_session(store, "long", "desktop")
    seed_messages(store, "long", *[_say("comet comet comet") for _ in range(300)])
    store.lineage.publish_compression_child(
        "long", CompressionChild(session_id="long-2", source="desktop"),
        [NewMessage.from_live(_say("comet again"))], require_compression_lease=False)
    seed_session(store, "titled", "desktop", title="Comet plans", archived=True)
    seed_messages(store, "titled", _say("hello"))
    # Matches in every lane at once.
    seed_session(store, "comet-id", "desktop", title="The comet")
    seed_messages(store, "comet-id", _say("comet"))
    seed_session(store, "other", "desktop")
    seed_messages(store, "other", _say("unrelated"))

    pages = _pages("comet", 100)
    ids = _ids(pages)

    assert len(ids) == len(set(ids))
    assert set(ids) == {f"content-{n}" for n in range(HITS)} | {"long-2", "titled", "comet-id"}
    assert all(len(page) == 100 for page in pages[:-1])
    # Few chats match by name, so content matches cannot push them out of the first page.
    assert {"titled", "comet-id"} <= {row["session_id"] for row in pages[0]}


def test_many_title_matches_page_without_overlap(homes):
    store = homes["default"]
    for n in range(25):
        seed_session(store, f"t{n}", "desktop", title=f"Comet {n}")
        seed_messages(store, f"t{n}", _say("comet" if n % 2 else "hello"))
    seed_session(store, "words", "desktop")
    seed_messages(store, "words", _say("comet"))

    ids = _ids(_pages("comet", 10))

    assert sorted(ids) == sorted([f"t{n}" for n in range(25)] + ["words"])


def test_each_profile_pages_its_own_history(homes):
    for name, store in homes.items():
        for n in range(30):
            seed_session(store, f"{name}-{n}", "desktop")
            seed_messages(store, f"{name}-{n}", _say("comet"))

    for name in homes:
        rows = [row for page in _pages("comet", 20, profile=name) for row in page]
        assert {row["session_id"] for row in rows} == {f"{name}-{n}" for n in range(30)}
        assert {row["profile"] for row in rows} == {name}


def test_a_paged_row_says_which_project_it_is_in_and_whether_it_is_settled(homes):
    store = homes["default"]
    seed_session(store, "filed", "desktop", cwd="/work/site", git_repo_root="/work")
    seed_messages(store, "filed", _say("comet"))

    [row] = _search("comet", offset=0)["results"]

    listed = store.sessions.summary("filed").as_list_row()
    keys = ("cwd", "git_repo_root", "project_id", "settled_at", "settle_revision", "runtime_generation", "runtime_revision",
            "last_message_id")
    assert {key: row[key] for key in keys} == {key: listed[key] for key in keys}
    assert row["cwd"] == "/work/site"
    assert row["pinned"] is False


def test_a_client_that_does_not_page_gets_todays_answer(homes):
    store = homes["default"]
    for n in range(30):
        seed_session(store, f"s{n}", "desktop")
        seed_messages(store, f"s{n}", _say("comet"))

    answer = _search("comet")

    assert set(answer) == {"results"}
    assert len(answer["results"]) == 20
    assert not {"cwd", "project_id", "settled_at"} & set(answer["results"][0])


@pytest.mark.parametrize("paging", [{}, {"offset": 0}])
def test_a_search_stops_reading_once_it_has_its_answer(homes, monkeypatch, paging):
    store = homes["default"]
    for n in range(100):
        seed_session(store, f"s{n}", "desktop")
        seed_messages(store, f"s{n}", _say("comet"))
    read = []
    get = type(store.sessions).get
    monkeypatch.setattr(type(store.sessions), "get", lambda sessions, sid, *a, **k: read.append(sid) or get(sessions, sid, *a, **k))

    assert len(_search("comet", **paging)["results"]) == 20
    # One more tells a paged search whether another page follows.
    assert len(set(read)) <= 20 + len(paging)
