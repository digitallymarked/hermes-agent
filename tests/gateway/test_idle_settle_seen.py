"""What the idle settle knows of a chat having been read, kept by the gateway that owns the store.

The sweep settles a chat only on evidence that its last answer was seen. The app keeps its own read state, and the
unread flag's watermark is not stamped for it, so the owner records a sighting from what its clients already tell
it: which sessions a window shows while its user is at the computer (``client.activity``) and whose hand is on a
session. Driven through the native socket's real dispatch, as ``test_session_presence.py`` is; the turn is a stub
that writes its answer on the test's word.
"""
from __future__ import annotations

import asyncio
import time

import pytest

import session_retention
from gateway.session_persistence import authority_persistence
from persistence import SessionId
from persistence.conversation.messages import NewMessage
from persistence.housekeeping.maintenance import AUTO_SETTLE_SEEN_PREFIX
from tests.gateway.test_local_desktop_identity import _connect
from tests.gateway.test_session_presence import _attach, _Client, _report, _session

DAY = 86400.0
ON, OFF = "sessions:\n  auto_settle_days: 7\n", "sessions:\n  auto_settle_days: 0\n"


async def _owner(tmp_path, monkeypatch, config=ON):
    """The gateway that owns the profile's store, after its housekeeping looked at the idle settle's switch."""
    from gateway.run_profile_reconcile import idle_settle_switch_look

    conn = await _connect(tmp_path, monkeypatch, config=config)
    await asyncio.to_thread(idle_settle_switch_look)
    return conn


@pytest.fixture
def answer(monkeypatch):
    """Every submitted turn writes its answer once this is set; a test clears it to hold a turn open."""
    may_answer = asyncio.Event()
    may_answer.set()

    async def execute(owner, ref, row):
        await may_answer.wait()
        store = authority_persistence(owner)
        target = store.bindings.receipt(ref.session_id).current_target
        await asyncio.to_thread(store.messages.append, SessionId(target), NewMessage(role="assistant", content="done"))
        owner.pending_results[row["admission_id"]] = {"result": {"final_response": "done", "completed": True}, "usage": {}}
        return "done"

    monkeypatch.setattr("gateway.session_finite.execute_finite_admission", execute)
    return may_answer


async def _submit(client, sid):
    reply = await client.call("prompt.submit", session_id=sid, input_id="first", text="hello")
    assert "result" in reply, reply


async def _turn_ends(conn, sid):
    await asyncio.wait_for(conn.authority.sessions[sid].task, 20)


def _settled_a_month_on(conn) -> int:
    """How many chats the sweep settles once every one of them has been idle for the period."""
    result = session_retention.run_auto_settle(authority_persistence(conn.authority), 7, now=time.time() + 30 * DAY)
    assert "error" not in result, result
    return result["settled"]


def _sightings(conn) -> list[str]:
    return [entry.key for entry in authority_persistence(conn.authority).state_meta.list_prefix(AUTO_SETTLE_SEEN_PREFIX)]


@pytest.mark.asyncio
async def test_a_chat_that_finished_with_nobody_at_it_stays_until_someone_reads_it(tmp_path, monkeypatch, answer):
    conn = await _owner(tmp_path, monkeypatch)
    sender, reader = _Client(conn), _Client(conn)
    try:
        sid = await _session(sender, "a")
        answer.clear()
        await _submit(sender, sid)
        # The sender leaves before the answer: it lands with no client attached.
        await sender.connection.close()
        answer.set()
        await _turn_ends(conn, sid)

        # CONTRACT: nothing says the answer was seen, so the chat is not settled however long it sits.
        assert _settled_a_month_on(conn) == 0

        # Read later: a client opens the chat and shows it to its user.
        await _attach(reader, sid)
        await _report(reader, [sid], 0)
        assert _settled_a_month_on(conn) == 1
    finally:
        await reader.connection.close()
        await sender.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
async def test_a_chat_read_as_it_finishes_needs_no_later_look(tmp_path, monkeypatch, answer):
    conn = await _owner(tmp_path, monkeypatch)
    client = _Client(conn)
    try:
        sid = await _session(client, "a")
        await _attach(client, sid)
        answer.clear()
        await _submit(client, sid)
        # The window shows the chat, its user at the computer, while the answer is still to come.
        await _report(client, [sid], 0)
        answer.set()
        await _turn_ends(conn, sid)
        # The user moves on at once: the window never reports this chat again.
        await _report(client, [], 0)

        assert _settled_a_month_on(conn) == 1
    finally:
        await client.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
async def test_a_chat_read_on_another_device_is_read(tmp_path, monkeypatch, answer):
    conn = await _owner(tmp_path, monkeypatch)
    desk, phone = _Client(conn), _Client(conn)
    try:
        sid = await _session(desk, "a")
        await _attach(desk, sid)
        answer.clear()
        await _submit(desk, sid)
        # The first device keeps the chat open in a tab nobody is looking at: its window shows another view.
        await _report(desk, [], 300)
        answer.set()
        await _turn_ends(conn, sid)

        # CONTRACT: a client that merely holds the chat open is not a reader.
        assert _settled_a_month_on(conn) == 0

        await _attach(phone, sid)
        await _report(phone, [sid], 2)
        # CONTRACT: the record is the store's, so a reading on any device counts.
        assert _settled_a_month_on(conn) == 1
    finally:
        await phone.connection.close()
        await desk.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
async def test_a_window_showing_two_chats_does_not_say_which_one_was_read(tmp_path, monkeypatch, answer):
    """The app marks the chat it is not focused on unread when that one finishes, and a report does not say which
    of the two has the focus."""
    conn = await _owner(tmp_path, monkeypatch)
    client = _Client(conn)
    try:
        finishing, beside = await _session(client, "a"), await _session(client, "b")
        for sid in (finishing, beside):
            await _attach(client, sid)
        answer.clear()
        await _submit(client, finishing)
        await _report(client, [finishing, beside], 0)
        answer.set()
        await _turn_ends(conn, finishing)
        await _report(client, [finishing, beside], 0)

        # CONTRACT: unknown is not read, at the end of the turn or after it.
        assert _sightings(conn) == [] and _settled_a_month_on(conn) == 0

        await _report(client, [finishing], 0)
        assert _settled_a_month_on(conn) == 1
    finally:
        await client.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("report", [
    {"idle_seconds": 0, "can_alert": False},
    {"idle_seconds": 600},
    {"idle_seconds": 0, "away": True},
], ids=["a window that cannot show it to anyone", "a user long gone from the computer", "a locked screen"])
async def test_a_report_that_puts_nobody_in_front_of_the_chat_is_not_a_reading(tmp_path, monkeypatch, answer, report):
    conn = await _owner(tmp_path, monkeypatch)
    sender, client = _Client(conn), _Client(conn)
    try:
        sid = await _session(sender, "a")
        answer.clear()
        await _submit(sender, sid)
        await sender.connection.close()
        answer.set()
        await _turn_ends(conn, sid)
        await _attach(client, sid)

        reply = await client.call("client.activity", sessions=[] if report.get("away") else [sid], basis="system", **report)

        assert reply["result"] == {}
        assert _sightings(conn) == [] and _settled_a_month_on(conn) == 0
    finally:
        await client.connection.close()
        await sender.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
async def test_with_the_sweep_off_nothing_is_recorded(tmp_path, monkeypatch, answer):
    conn = await _owner(tmp_path, monkeypatch, config=OFF)
    client = _Client(conn)
    try:
        sid = await _session(client, "a")
        await _attach(client, sid)
        await _report(client, [sid], 0)
        await _submit(client, sid)
        await _turn_ends(conn, sid)
        await _report(client, [sid], 0)

        assert _sightings(conn) == []
    finally:
        await client.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
async def test_a_sighting_leaves_the_unread_flag_alone_and_is_written_once_per_answer(tmp_path, monkeypatch, answer):
    conn = await _owner(tmp_path, monkeypatch)
    client = _Client(conn)
    store = authority_persistence(conn.authority)
    try:
        sid = await _session(client, "a")
        await _attach(client, sid)
        await _submit(client, sid)
        await _turn_ends(conn, sid)
        await _report(client, [sid], 0)
        [key] = _sightings(conn)
        seen = store.state_meta.get(key)

        # The window keeps reporting the chat while its user stays at it, with nothing new to read.
        for _ in range(3):
            await _report(client, [sid], 0)

        assert store.state_meta.get(key) == seen
        # CONTRACT: every client's unread state is what it was: the chat was never tracked, and still is not.
        target = store.bindings.receipt(sid).current_target
        assert store.sessions.get(SessionId(target)).last_read_at is None
        assert store.sessions.summary(SessionId(target), compact_rows=True).unread is False
    finally:
        await client.connection.close()
        await conn.connection.close()
