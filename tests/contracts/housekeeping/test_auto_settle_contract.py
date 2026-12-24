"""Contract: ``session_retention.run_auto_settle`` settles chats left idle for the configured period, and only those.

Every case injects the sweep's clock (``now``) and the transcript timestamps, so no case waits on wall time.
"""

from __future__ import annotations

import shlex
import sys
import time
from datetime import datetime, UTC

import pytest

import session_retention
from persistence import SessionId
from persistence.authority import runtime as rt
from persistence.conversation.messages import NewMessage
from persistence.conversation.sessions import END_REASON_COMPRESSION, NewSession, SessionLineageKind, SessionOrder, SessionQuery
from persistence.housekeeping.maintenance import AUTO_SETTLE_REOPENED_PREFIX, AUTO_SETTLE_SINCE_KEY
from terminal_backends.process_registry import process_registry
from tests.contracts.workers import _support as workers
from tests.waiting import wait_until

DAY = 86400.0
#: When the sweep is first switched on in these cases.
ON = datetime(2026, 1, 1, 12, 0, 0, tzinfo=UTC).timestamp()


def _chat(store, sid: str, at: float, source: str = "desktop", **fields) -> SessionId:
    """A chat whose last activity is the message stamped ``at``."""
    session_id = SessionId(sid)
    store.sessions.create(NewSession(session_id=session_id, source=source, **fields))
    store.messages.append(session_id, NewMessage(role="user", content=f"hello {sid}", timestamp=at))
    return session_id


def _sweep(store, days: float, now: float) -> int:
    result = session_retention.run_auto_settle(store, days, now=now)
    assert "error" not in result
    return result["settled"]


def _settled(store) -> set[str]:
    query = SessionQuery(order=SessionOrder.LAST_ACTIVE, settled="only")
    return {str(entry.session.session_id) for entry in store.sessions.list_sessions(query)}


def _active(store) -> set[str]:
    query = SessionQuery(order=SessionOrder.LAST_ACTIVE, settled="exclude")
    return {str(entry.session.session_id) for entry in store.sessions.list_sessions(query)}


def _stamps(store, *sids) -> dict:
    return {sid: store.sessions.get(SessionId(sid)).settled_at for sid in sids}


def _epoch(backend, scope) -> int:
    return backend.begin_epoch(scope, "instance-contract")


def _edit(store, epoch, sid, **flags):
    """A sidebar edit as a client makes it: through the authority, at the row's current revision."""
    return store.runtime.mutate(
        epoch, principal_id="p", session_id=sid, request_id=f"edit-{time.monotonic_ns()}",
        expected_revision=store.sessions.get(SessionId(sid)).runtime_revision, command=rt.Sidebar(**flags), owner=None).result


def _turn(store, epoch, sid):
    """A queued prompt on ``sid``."""
    return store.admissions.admit(epoch=epoch, principal_id="p", session_id=sid, request_id=f"turn-{sid}", payload={"text": "go"})[0]


@pytest.fixture
def on(backend, scope_a):
    """A store whose sweep was switched on at :data:`ON`."""
    store = backend.open(scope_a)
    assert _sweep(store, 7, ON) == 0
    return store


@pytest.fixture
def later():
    """A sweep time by which every chat of a case, one created just now included, has been idle for the period."""
    return time.time() + 30 * DAY


def test_turning_it_on_settles_nothing_old_and_later_settles_what_went_idle_since(backend, scope_a):
    store = backend.open(scope_a)
    _chat(store, "old", ON - 30 * DAY)

    # CONTRACT: switching it on settles nothing, however long a chat has been idle.
    assert _sweep(store, 7, ON) == 0
    assert _settled(store) == set()

    _chat(store, "idle", ON + DAY)
    _chat(store, "recent", ON + 6 * DAY)

    # CONTRACT: not before the full period has passed since the chat's last activity.
    assert _sweep(store, 7, ON + 7 * DAY) == 0
    # CONTRACT: once it has, only the chat active after the switch-on is settled.
    assert _sweep(store, 7, ON + 8 * DAY + 1) == 1
    assert _settled(store) == {"idle"}
    assert _active(store) == {"old", "recent"}
    # CONTRACT: a settled chat is not settled twice.
    assert _sweep(store, 7, ON + 8 * DAY + 2) == 0


def test_switching_it_on_under_a_slow_clock_spares_the_chats_already_there(backend, scope_a):
    store = backend.open(scope_a)
    _chat(store, "old", ON + 5 * DAY)

    # CONTRACT: the clock was days behind at the switch-on; once it is right, no chat from before the switch-on qualifies.
    assert _sweep(store, 7, ON) == 0
    assert _sweep(store, 7, ON + 30 * DAY) == 0
    _chat(store, "new", ON + 31 * DAY)
    assert _sweep(store, 7, ON + 60 * DAY) == 1
    assert _active(store) == {"old"}


def test_changing_the_period_keeps_the_start_and_never_then_on_starts_afresh(on):
    _chat(on, "first", ON + DAY)
    # CONTRACT: a new period measures from the original switch-on.
    assert _sweep(on, 3, ON + 5 * DAY) == 1
    _chat(on, "between", ON + 6 * DAY)
    # CONTRACT: Never settles nothing and reopens nothing.
    assert _sweep(on, 0, ON + 60 * DAY) == 0
    assert _settled(on) == {"first"}
    # CONTRACT: switching it on again starts afresh, so a chat last active before that never qualifies.
    assert _sweep(on, 3, ON + 61 * DAY) == 0
    _chat(on, "after", ON + 62 * DAY)
    assert _sweep(on, 3, ON + 90 * DAY) == 1
    assert _settled(on) == {"first", "after"}


def test_never_settles_pinned_unread_archived_hidden_cron_delegated_or_draft_chats(backend, scope_a, on, later):
    epoch = _epoch(backend, scope_a)
    _chat(on, "plain", ON + DAY)
    on.sessions.set_pinned(_chat(on, "pinned", ON + DAY), True)
    on.sessions.set_read(_chat(on, "unread", ON + DAY), False)
    on.sessions.set_archived(_chat(on, "archived", ON + DAY), True)
    _chat(on, "hidden", ON + DAY)
    _edit(on, epoch, "hidden", hidden=True)
    _chat(on, "cron", ON + DAY, source="cron")
    _chat(on, "subagent", ON + DAY, source="subagent", parent_session_id=SessionId("pinned"), lineage_kind=SessionLineageKind.DELEGATE)
    on.sessions.create(NewSession(session_id=SessionId("draft"), source="desktop"))

    assert _sweep(on, 7, later) == 1
    assert _stamps(on, "plain", "pinned", "unread", "archived", "hidden", "cron", "subagent", "draft") == {
        "plain": later, "pinned": None, "unread": None, "archived": None, "hidden": None, "cron": None, "subagent": None, "draft": None}


def test_never_settles_a_chat_with_queued_or_running_work(backend, scope_a, on, later):
    epoch = _epoch(backend, scope_a)
    _turn(on, epoch, _chat(on, "queued", ON + DAY))
    running = _turn(on, epoch, _chat(on, "running", ON + DAY))
    claimed = on.admissions.claim(epoch=epoch, session_id=SessionId("running"))

    assert _sweep(on, 7, later) == 0
    # CONTRACT: the same chat qualifies once its turn has ended.
    on.admissions.settle(epoch=epoch, admission_id=running.admission_id, generation=claimed.generation, outcome="completed")
    assert _sweep(on, 7, later) == 1
    assert _stamps(on, "queued", "running") == {"queued": None, "running": later}


def test_never_settles_a_chat_whose_turn_holds_a_lease(on, later):
    # A turn outside the admission queue (the classic CLI path) is known only by its lease.
    assert on.coordination.try_acquire_turn_lease(session_id=_chat(on, "leased", ON + DAY), holder="turn-1")

    assert _sweep(on, 7, later) == 0
    assert _stamps(on, "leased") == {"leased": None}


def test_never_settles_a_chat_with_a_registered_background_worker(backend, scope_a, on, later):
    workers.require_workers(backend)
    sid = _chat(on, "worked", ON + DAY)
    workers.register(backend, scope_a, workers.begin_epoch(backend, scope_a), session_id=sid)

    assert _sweep(on, 7, later) == 0
    assert _stamps(on, "worked") == {"worked": None}


@pytest.mark.parametrize("spawned_under", ["chat", "root", "helper"])
def test_never_settles_a_chat_while_a_background_process_of_it_runs(on, later, tmp_path, spawned_under):
    root = _chat(on, "root", ON + DAY)
    on.sessions.end(root, END_REASON_COMPRESSION)
    _chat(on, "chat", ON + DAY, parent_session_id=root)
    _chat(on, "helper", ON + DAY, source="subagent", parent_session_id=SessionId("chat"), lineage_kind=SessionLineageKind.DELEGATE)
    # The process runs until ``done`` exists, so it ends on the test's word and not on a signal's timing.
    done = tmp_path / "done"
    waits = "import os, sys, time\nwhile not os.path.exists(sys.argv[1]): time.sleep(0.05)"
    command = " ".join(shlex.quote(part) for part in (sys.executable, "-c", waits, str(done)))
    process_registry.spawn_local(command, cwd=str(tmp_path), task_id=spawned_under, owner_task_id=spawned_under,
                                 session_key="agent:main:local:dm:chat")

    try:
        # CONTRACT: a terminal process left running has no stored record; the chat that started it, in this segment, an earlier one or through a subagent, is kept.
        assert _sweep(on, 7, later) == 0
    finally:
        done.touch()
    # CONTRACT: the same chat qualifies once the process has ended.
    wait_until(lambda: _sweep(on, 7, later) == 1, what="the chat to settle once its process ended")
    assert _stamps(on, "root", "chat") == {"root": later, "chat": later}


def test_never_settles_a_chat_whose_last_turn_failed_until_it_is_read(backend, scope_a, on, later):
    epoch = _epoch(backend, scope_a)
    failed = _turn(on, epoch, _chat(on, "failed", ON + DAY))
    claimed = on.admissions.claim(epoch=epoch, session_id=SessionId("failed"))
    on.admissions.settle(epoch=epoch, admission_id=failed.admission_id, generation=claimed.generation, outcome="failed")

    # CONTRACT: nothing says anyone saw the failure.
    assert _sweep(on, 7, later) == 0
    on.sessions.set_read(SessionId("failed"), True)
    assert _sweep(on, 7, later) == 1


def test_a_failure_before_a_compression_still_waits_to_be_read(backend, scope_a, on, later):
    epoch = _epoch(backend, scope_a)
    root = _chat(on, "root", ON + DAY)
    failed = _turn(on, epoch, root)
    claimed = on.admissions.claim(epoch=epoch, session_id=root)
    on.admissions.settle(epoch=epoch, admission_id=failed.admission_id, generation=claimed.generation, outcome="failed")
    on.sessions.end(root, END_REASON_COMPRESSION)
    _chat(on, "tip", ON + DAY, parent_session_id=root)

    # CONTRACT: the chat's last turn is its lineage's, whichever segment ran it.
    assert _sweep(on, 7, later) == 0
    on.sessions.set_read(SessionId("tip"), True)
    assert _sweep(on, 7, later) == 1


def test_never_settles_a_chat_whose_delegated_work_is_recent_or_running(backend, scope_a, on, later):
    epoch = _epoch(backend, scope_a)
    for parent, child in (("lead-a", "worker-a"), ("lead-b", "worker-b")):
        _chat(on, parent, ON + DAY)
        _chat(on, child, ON + DAY, source="subagent", parent_session_id=SessionId(parent), lineage_kind=SessionLineageKind.DELEGATE)
    # One subagent wrote inside the period; the other has a turn queued.
    on.messages.append(SessionId("worker-a"), NewMessage(role="assistant", content="still at it", timestamp=later - DAY))
    _turn(on, epoch, SessionId("worker-b"))

    assert _sweep(on, 7, later) == 0
    assert _stamps(on, "lead-a", "lead-b") == {"lead-a": None, "lead-b": None}


def test_settles_the_whole_compression_lineage_by_its_newest_activity(on, later):
    root = _chat(on, "root", ON - DAY)
    on.sessions.end(root, END_REASON_COMPRESSION)
    _chat(on, "tip", ON + DAY, parent_session_id=root)
    pinned_root = _chat(on, "kept-root", ON + DAY)
    on.sessions.set_pinned(pinned_root, True)
    on.sessions.end(pinned_root, END_REASON_COMPRESSION)
    _chat(on, "kept-tip", ON + DAY, parent_session_id=pinned_root)

    # CONTRACT: the continuation's activity qualifies the chat, and both segments carry the stamp.
    assert _sweep(on, 7, later) == 1
    assert _stamps(on, "root", "tip") == {"root": later, "tip": later}
    # CONTRACT: a pin on any segment keeps the whole chat.
    assert _stamps(on, "kept-root", "kept-tip") == {"kept-root": None, "kept-tip": None}


def test_a_chat_reopened_by_hand_waits_for_new_activity(backend, scope_a):
    store, epoch, today = backend.open(scope_a), _epoch(backend, scope_a), time.time()
    assert _sweep(store, 7, today - 60 * DAY) == 0
    sid = _chat(store, "chat", today - 50 * DAY)
    assert _sweep(store, 7, today - 40 * DAY) == 1

    assert _edit(store, epoch, "chat", settled=False)["settled"] is False
    # CONTRACT: idle for the full period again, but nothing happened in it since the reopen.
    assert _sweep(backend.open(scope_a), 7, today + 30 * DAY) == 0
    assert _active(store) == {"chat"}
    # CONTRACT: activity after the reopen starts the period anew.
    store.messages.append(sid, NewMessage(role="user", content="one more thing", timestamp=today + 31 * DAY))
    assert _sweep(store, 7, today + 35 * DAY) == 0
    assert _sweep(store, 7, today + 39 * DAY) == 1


def test_a_reopen_while_the_sweep_is_off_is_not_recorded(backend, scope_a):
    store, epoch = backend.open(scope_a), _epoch(backend, scope_a)
    _chat(store, "chat", ON)
    _edit(store, epoch, "chat", settled=True)
    _edit(store, epoch, "chat", settled=False)

    assert store.state_meta.list_prefix(AUTO_SETTLE_REOPENED_PREFIX) == ()


@pytest.mark.parametrize("change", ["message", "pin", "archive", "turn", "unread"])
def test_a_change_between_selection_and_write_wins(backend, scope_a, on, later, monkeypatch, change):
    epoch = _epoch(backend, scope_a)
    sid = _chat(on, "chat", ON + DAY)
    arrive = {
        "message": lambda: on.messages.append(sid, NewMessage(role="user", content="wait", timestamp=later)),
        "pin": lambda: _edit(on, epoch, "chat", pinned=True),
        "archive": lambda: on.sessions.set_archived(sid, True),
        "turn": lambda: _turn(on, epoch, sid),
        "unread": lambda: _edit(on, epoch, "chat", unread=True),
    }[change]
    settle = on.maintenance.auto_settle_lineage

    def settle_after_the_change(session_id, **kwargs):
        arrive()
        return settle(session_id, **kwargs)

    monkeypatch.setattr(on.maintenance, "auto_settle_lineage", settle_after_the_change)

    assert _sweep(on, 7, later) == 0
    assert _stamps(on, "chat") == {"chat": None}


def test_an_automatically_settled_chat_reopens_like_any_other(backend, scope_a, on, later):
    epoch = _epoch(backend, scope_a)
    for sid in ("one", "two", "three"):
        _chat(on, sid, ON + DAY)
    assert _sweep(on, 7, later) == 3

    # CONTRACT: opening a settled chat marks it read and leaves it settled.
    _edit(on, epoch, "one", unread=False)
    assert _settled(on) == {"one", "two", "three"}
    # CONTRACT: Reopen works for one or several.
    for sid in ("one", "two"):
        _edit(on, epoch, sid, settled=False)
    assert _active(on) == {"one", "two"}
    # CONTRACT: switching the sweep off leaves what it settled alone.
    assert _sweep(on, 0, later + DAY) == 0
    assert _settled(on) == {"three"}


def test_one_profile_s_sweep_leaves_the_other_profile_alone(backend, scope_a, scope_b, on, later):
    other = backend.open(scope_b)
    _chat(on, "mine", ON + DAY)
    _chat(other, "theirs", ON + DAY)

    assert _sweep(on, 7, later) == 1
    assert _stamps(other, "theirs") == {"theirs": None}
    assert not other.state_meta.get(AUTO_SETTLE_SINCE_KEY)
