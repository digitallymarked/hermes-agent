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
    for route in ("/api/profiles/sessions", "/api/profiles/sessions/sidebar"):
        assert client.get(route, params={"settled": "maybe"}).status_code == 422
