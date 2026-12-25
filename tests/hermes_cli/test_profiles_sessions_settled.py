"""Settling a chat over HTTP: the write, both sidebar reads, and the project tree agree on it."""
import pytest
from starlette.testclient import TestClient


@pytest.fixture
def client(_isolate_hermes_home, monkeypatch):
    from hermes_cli.web_routers import profiles as profiles_routes
    from hermes_cli.web_server import _SESSION_HEADER_NAME, _SESSION_TOKEN, app
    from persistence_assembly import open_persistence, profile_scope
    from tests.fixtures.storage_seed import seed_messages, seed_session

    monkeypatch.setattr(profiles_routes, "_SIDEBAR_CACHE_TTL_SECONDS", 0.0)
    with open_persistence(profile_scope()) as store:
        for sid in ("done", "open"):
            seed_session(store, sid, "desktop")
            seed_messages(store, sid, {"role": "user", "content": f"hello {sid}"})
    client = TestClient(app)
    client.headers[_SESSION_HEADER_NAME] = _SESSION_TOKEN
    return client


def _settle(client, sid, settled):
    snapshot = client.get(f"/api/sessions/{sid}/mutation-snapshot").json()
    response = client.patch(f"/api/sessions/{sid}", json={
        "request_id": f"{sid}-{settled}", "expected_revision": snapshot["runtime_revision"], "settled": settled})
    assert response.status_code == 200, response.text


def _ids(page):
    return {row["id"] for row in page["sessions"]}


def test_a_settled_chat_leaves_the_sidebar_page_and_is_listed_as_settled(client):
    _settle(client, "done", True)

    sidebar = client.get("/api/profiles/sessions/sidebar", params={"settled": "exclude"}).json()
    assert _ids(sidebar["recents"]) == {"open"}

    shelf = client.get("/api/profiles/sessions", params={"settled": "only", "limit": 1}).json()
    assert _ids(shelf) == {"done"}
    assert shelf["total"] == 1
    assert shelf["sessions"][0]["settled_at"] > 0


@pytest.mark.parametrize("settled", ["include", "exclude", "only"])
def test_the_sidebar_s_count_of_a_profile_s_chats_is_the_list_s_own(client, settled):
    """An agent's card shows this count above its list, so the two have to leave out the same chats."""
    _add_chat("also-open")
    _settle(client, "done", True)

    recents = client.get("/api/profiles/sessions/sidebar", params={"settled": settled}).json()["recents"]

    [usage] = recents["profiles_usage"].values()
    assert usage["sessions"] == len(recents["sessions"]) == {"include": 3, "exclude": 2, "only": 1}[settled]


def test_clients_that_do_not_ask_keep_seeing_settled_chats(client):
    _settle(client, "done", True)

    assert _ids(client.get("/api/profiles/sessions/sidebar").json()["recents"]) == {"done", "open"}
    assert _ids(client.get("/api/profiles/sessions").json()) == {"done", "open"}


def test_unsettling_returns_the_chat_to_the_sidebar_page(client):
    _settle(client, "done", True)
    _settle(client, "done", False)

    sidebar = client.get("/api/profiles/sessions/sidebar", params={"settled": "exclude"}).json()
    assert _ids(sidebar["recents"]) == {"done", "open"}


def test_the_settled_page_is_ordered_by_when_each_chat_was_settled(client):
    # "open" is the more recently active chat; "done" is settled last.
    _settle(client, "open", True)
    _settle(client, "done", True)

    pages = [client.get("/api/profiles/sessions", params={"settled": "only", "limit": 1, "offset": offset}).json()
             for offset in (0, 1)]

    assert [row["id"] for page in pages for row in page["sessions"]] == ["done", "open"]
    assert pages[0]["total"] == 2


def test_an_unknown_settled_filter_is_refused(client):
    for route in ("/api/profiles/sessions", "/api/profiles/sessions/sidebar", "/api/sessions"):
        assert client.get(route, params={"settled": "maybe", "order": "recent"}).status_code == 422


def _add_chat(sid):
    from persistence_assembly import open_persistence, profile_scope
    from tests.fixtures.storage_seed import seed_messages, seed_session

    with open_persistence(profile_scope()) as store:
        seed_session(store, sid, "desktop")
        seed_messages(store, sid, {"role": "user", "content": f"hello {sid}"})


@pytest.mark.parametrize("route", ["/api/profiles/sessions", "/api/sessions"])
def test_one_profile_s_list_and_the_list_of_all_profiles_filter_settled_chats_alike(client, route):
    """A remote or separately served profile is read through ``/api/sessions``: the same views, order and totals."""
    _add_chat("also-open")
    _settle(client, "open", True)
    _settle(client, "done", True)

    def page(**params):
        return client.get(route, params={"order": "recent", **params}).json()

    # CONTRACT: the settled view is ordered by when each chat was settled, newest first, and counts all of it.
    shelf = [page(settled="only", limit=1, offset=offset) for offset in (0, 1)]
    assert [row["id"] for part in shelf for row in part["sessions"]] == ["done", "open"]
    assert [part["total"] for part in shelf] == [2, 2]
    # CONTRACT: the active view leaves them out of the rows and of the total; no filter lists everything.
    assert (_ids(page(settled="exclude")), page(settled="exclude")["total"]) == ({"also-open"}, 1)
    assert (_ids(page()), page()["total"]) == ({"also-open", "done", "open"}, 3)
    # CONTRACT: settled is decided by activity, so it needs the order that reads it.
    assert client.get(route, params={"settled": "only", "order": "created"}).status_code == 400


def test_a_page_that_leaves_settled_chats_out_reads_one_page_of_each_profile(client, monkeypatch):
    """The stock sidebar asks for this view on every refresh: the store is asked for the page and for a count,
    never for every chat a profile has."""
    from hermes_cli.web_routers import profiles as profiles_routes

    for sid in ("also-open", "third-open"):
        _add_chat(sid)
    _settle(client, "done", True)
    asked = []
    read = profiles_routes._session_rows

    def reading(store, *, limit, **query):
        asked.append(limit)
        return read(store, limit=limit, **query)

    monkeypatch.setattr(profiles_routes, "_session_rows", reading)

    page = client.get("/api/profiles/sessions", params={"settled": "exclude", "limit": 2}).json()

    assert (len(page["sessions"]), page["total"], asked) == (2, 3, [2])
