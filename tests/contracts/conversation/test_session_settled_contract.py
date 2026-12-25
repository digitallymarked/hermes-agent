"""Contract: a settled chat leaves the active listing, keeps its history, and returns on new activity."""
from __future__ import annotations

import dataclasses
import time

import pytest

from persistence import AuthorityRefusal
from persistence.authority import runtime as rt
from persistence.conversation.messages import NewMessage
from persistence.conversation.sessions import (
    END_REASON_COMPRESSION, NewSession, SessionCountQuery, SessionId, SessionOrder, SessionQuery, SessionWindow,
)
from tests.waiting import wait_until


def _say(store, sid, text, **fields):
    store.messages.append(SessionId(sid), NewMessage(role="user", content=text, **fields))


def _chat(store, sid, **fields):
    store.sessions.create(NewSession(session_id=sid, source="desktop", **fields))
    _say(store, sid, f"hello {sid}")


def _listed(store, settled, **filters):
    query = SessionQuery(order=SessionOrder.LAST_ACTIVE, settled=settled, **filters)
    return {str(entry.session.session_id) for entry in store.sessions.list_sessions(query)}


def _settled_page(store, limit=None, offset=0):
    query = SessionQuery(order=SessionOrder.LAST_ACTIVE, settled="only")
    return [str(entry.session.session_id) for entry in store.sessions.list_sessions(query, SessionWindow(limit, offset))]


def _settle_in_turn(store, edit, sid):
    edit(sid, settled=True)
    stamp = store.sessions.get(SessionId(sid)).settled_at
    wait_until(lambda: time.time() > stamp, what="the clock to pass the settle watermark")
    return stamp


@pytest.fixture
def store(backend, scope_a):
    return backend.open(scope_a)


@pytest.fixture
def edit(store):
    epoch = store.runtime.begin_epoch(instance_id="settle")
    requests = iter(range(100))

    def run(sid, **flags):
        return store.runtime.mutate(
            epoch, principal_id="p", session_id=sid, request_id=f"r{next(requests)}",
            expected_revision=store.sessions.get(sid).runtime_revision, command=rt.Sidebar(**flags), owner=None).result

    run.epoch = epoch
    return run


def test_settling_moves_only_that_chat_out_of_the_active_listing(store, edit):
    _chat(store, "done")
    _chat(store, "other")

    assert edit("done", settled=True)["settled"] is True

    assert _listed(store, "exclude") == {"other"}
    assert _listed(store, "only") == {"done"}
    assert _listed(store, "include") == {"done", "other"}


def test_settling_and_reopening_move_the_session_list_other_clients_watch(store, edit):
    _chat(store, "done")
    seen = [store.maintenance.session_projection_digest()[1]]
    for settled in (True, False):
        edit("done", settled=settled)
        # CONTRACT: another window reads its list again only when this projection moves.
        seen.append(store.maintenance.session_projection_digest()[1])
        assert seen[-1] != seen[-2]


def test_unsettling_restores_the_chat_without_new_activity(store, edit):
    _chat(store, "done")
    edit("done", settled=True)
    edit("done", settled=False)

    assert _listed(store, "exclude") == {"done"}
    assert store.sessions.get(SessionId("done")).settled_at is None


def test_new_activity_brings_a_settled_chat_back(store, edit):
    _chat(store, "done")
    edit("done", settled=True)
    _say(store, "done", "one more thing", timestamp=time.time() + 1)  # after the settle watermark

    assert _listed(store, "exclude") == {"done"}
    assert _listed(store, "only") == set()


def test_a_settle_leaves_a_pinned_or_archived_chat_as_it_is_unless_it_takes_the_pin_off_itself(store, edit):
    for sid, flags, reason in (("kept", {"pinned": True}, "session_pinned"), ("filed", {"archived": True}, "session_archived")):
        _chat(store, sid)
        edit(sid, **flags)
        before = store.sessions.get(SessionId(sid))
        # CONTRACT: another window's pin or archive can land after this one looked, so the write itself checks.
        with pytest.raises(AuthorityRefusal, match=f"^{reason}$"):
            edit(sid, settled=True)
        assert store.sessions.get(SessionId(sid)) == before

    edit("kept", settled=True, pinned=False)
    assert store.sessions.get(SessionId("kept")).pinned is False
    assert _listed(store, "exclude", include_pinned=True) == set()

    edit("kept", pinned=True)
    assert store.sessions.get(SessionId("kept")).settled_at is None
    assert _listed(store, "only") == set()


@pytest.mark.parametrize("flags", [
    {"settled": True, "pinned": True}, {"settled": True, "archived": True},
    {"settled_with": "p_web"}, {"settled": False, "settled_with": "p_web"}, {"settled": True, "settled_with": " "},
    {"expected_settled_at": 1.0}, {"settled": True, "expected_settled_at": 1.0}, {"settled": False, "expected_settled_at": "1"},
])
def test_an_edit_that_contradicts_itself_is_refused_whole(store, edit, flags):
    _chat(store, "chat")
    before = store.sessions.get(SessionId("chat"))

    with pytest.raises(AuthorityRefusal, match="^invalid_params$"):
        edit("chat", **flags)

    assert store.sessions.get(SessionId("chat")) == before


def test_the_receipt_says_whether_this_edit_moved_the_chat(store, edit):
    _chat(store, "chat")
    first = edit("chat", settled=True)
    stamp = store.sessions.get(SessionId("chat")).settled_at
    assert (first["settled"], first["settled_at"], first["settled_changed"]) == (True, stamp, True)

    # CONTRACT: a chat somebody else has settled keeps that settle: its time, its project, and its revision.
    again = edit("chat", settled=True, settled_with="p_web")
    assert (again["settled"], again["settled_at"], again["settled_changed"]) == (True, stamp, False)
    assert again["revision"] == first["revision"]
    assert store.sessions.get(SessionId("chat")).settled_with is None

    for moved in (True, False):  # the second time it is open already
        back = edit("chat", settled=False)
        assert (back["settled"], back["settled_at"], back["settled_changed"]) == (False, None, moved)


def test_an_undo_takes_back_the_settle_it_was_given_and_no_later_one(store, edit):
    _chat(store, "chat")
    mine = edit("chat", settled=True)["settled_at"]
    edit("chat", settled=False)
    theirs = _settle_in_turn(store, edit, "chat")
    assert theirs != mine

    undone = edit("chat", settled=False, expected_settled_at=mine)
    assert (undone["settled"], undone["settled_at"], undone["settled_changed"]) == (True, theirs, False)
    assert _listed(store, "only") == {"chat"}

    assert edit("chat", settled=False, expected_settled_at=theirs)["settled_changed"] is True
    assert _listed(store, "exclude") == {"chat"}


def test_a_chat_that_came_back_by_itself_has_nothing_to_undo_and_can_be_settled_again(store, edit):
    _chat(store, "chat")
    stamp = edit("chat", settled=True)["settled_at"]
    _say(store, "chat", "one more thing", timestamp=time.time() + 1)

    undone = edit("chat", settled=False, expected_settled_at=stamp)
    assert (undone["settled"], undone["settled_changed"]) == (False, False)

    # Its newest activity can be ahead of the store's clock: settled is settled all the same.
    again = edit("chat", settled=True)
    assert (again["settled"], again["settled_changed"]) == (True, True)
    assert _listed(store, "only") == {"chat"}


def test_a_chat_settled_with_a_project_says_which_until_it_is_back(store, edit):
    for sid in ("with", "alone"):
        _chat(store, sid)
    edit("with", settled=True, settled_with="p_web")
    edit("alone", settled=True)

    query = SessionQuery(order=SessionOrder.LAST_ACTIVE, settled="only")
    listed = {entry.session.session_id: entry.as_list_row() for entry in store.sessions.list_sessions(query, compact_rows=True)}
    assert {sid: row["settled_with"] for sid, row in listed.items()} == {"with": "p_web", "alone": None}

    edit("with", settled=False)
    edit("with", settled=True)
    assert store.sessions.get(SessionId("with")).settled_with is None


def test_a_chat_with_waiting_work_refuses_to_settle(store, edit):
    _chat(store, "busy")
    store.admissions.admit(epoch=edit.epoch, principal_id="p", session_id="busy", request_id="turn", payload={"input": "go"})

    with pytest.raises(AuthorityRefusal, match="^session_busy$"):
        edit("busy", settled=True)

    assert store.sessions.get(SessionId("busy")).settled_at is None
    assert edit("busy", settled=False)["settled"] is False


def test_the_settled_listing_leads_with_the_chat_settled_last_however_old_it_is(store, edit):
    for sid in ("stale", "middle", "fresh"):
        _chat(store, sid)
    for sid in ("fresh", "middle", "stale"):
        _settle_in_turn(store, edit, sid)

    assert _settled_page(store) == ["stale", "middle", "fresh"]
    assert _settled_page(store, limit=1) == ["stale"]
    assert _settled_page(store, limit=1, offset=2) == ["fresh"]


def test_each_settled_view_counts_the_chats_it_lists(store, edit):
    for sid in ("open", "done", "back"):
        _chat(store, sid)
    # Two chats that went through a compression: each is one chat, whichever segment its newest activity is on.
    for chat in ("quiet", "revived"):
        _chat(store, f"{chat}-root")
        store.sessions.end(SessionId(f"{chat}-root"), END_REASON_COMPRESSION)
        _chat(store, f"{chat}-tip", parent_session_id=SessionId(f"{chat}-root"))
    for sid in ("done", "back", "quiet-tip", "revived-tip"):
        edit(sid, settled=True)
    for sid in ("back", "revived-tip"):
        _say(store, sid, "one more thing", timestamp=time.time() + 1)  # after the settle watermark

    views = {"only": {"done", "quiet-tip"}, "exclude": {"open", "back", "revived-tip"}}
    views["include"] = views["only"] | views["exclude"]
    for settled, chats in views.items():
        assert _listed(store, settled) == chats
        # CONTRACT: the count is the listing's own total, so a page of it is a page of that many; the listing's
        # other filters narrow both alike.
        count = SessionCountQuery(settled=settled, exclude_children=True, include_hidden=False)
        assert store.sessions.count_sessions(count) == len(chats)
        assert store.sessions.count_sessions(dataclasses.replace(count, sources=("desktop",), min_message_count=1)) == len(chats)
        assert store.sessions.count_sessions(dataclasses.replace(count, sources=("telegram",))) == 0
    assert len(_settled_page(store, limit=1)) == 1


def test_a_chat_with_no_trusted_time_left_is_listed_and_counted_as_its_receipt_says(backend, scope_a, store, edit):
    def blank(sid, **fields):
        store.sessions.create(NewSession(session_id=SessionId(sid), source="desktop", **fields))

    for sid in ("whole", "early", "late", "root"):
        blank(sid)
    store.sessions.end(SessionId("root"), END_REASON_COMPRESSION)
    blank("tip", parent_session_id=SessionId("root"))
    edit("early", settled=True)
    # Outside the trusted epoch window: what a damaged page leaves in a cell.
    for sid in ("early", "late", "root", "tip"):
        backend.scope_store(scope_a)["sessions"][sid].update(last_activity_at=5e246, started_at=5e246)

    for sid in ("late", "tip"):
        receipt = edit(sid, settled=True)
        assert (receipt["settled"], receipt["settled_changed"]) == (True, True)
        assert receipt["settled_at"] <= time.time()

    damaged = {"early", "late", "tip"}
    for settled, chats in (("only", damaged), ("exclude", {"whole"}), ("include", damaged | {"whole"})):
        # CONTRACT: nothing says that the chat was active after its mark, so it is settled, and in no other view.
        assert _listed(store, settled) == chats
        assert store.sessions.count_sessions(SessionCountQuery(settled=settled, exclude_children=True)) == len(chats)

    for sid in damaged:
        assert edit(sid, settled=False)["settled_changed"] is True
    assert _listed(store, "exclude") == damaged | {"whole"}


def test_reading_a_settled_chat_keeps_it_settled(store, edit):
    _chat(store, "done")
    stamp = _settle_in_turn(store, edit, "done")

    edit("done", unread=False)

    assert store.sessions.get(SessionId("done")).last_read_at > stamp
    assert _listed(store, "only") == {"done"}
