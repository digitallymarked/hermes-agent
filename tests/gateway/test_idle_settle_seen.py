"""What the idle settle knows of a chat having been read, kept by the gateway that owns the store.

The sweep settles a chat only on evidence that its last answer was seen. The app keeps its own read state, and the
unread flag's watermark is not stamped for it, so the owner records a reading from what its clients report
(``client.activity``): the one chat that has the focus in a focused, visible window (``reading``). Everything else a
report says is about notifications: a window in the background, or a chat beside the one in use, can still alert its
user. Driven through the native socket's real dispatch, as ``test_session_presence.py`` is; the turn is a stub that
writes its answer, or fails without a row, on the test's word.
"""
from __future__ import annotations

import asyncio
import threading
import time
from types import SimpleNamespace

import pytest

import session_retention
from gateway.session_persistence import authority_persistence
from persistence import SessionId
from persistence.conversation.messages import NewMessage
from persistence.housekeeping.maintenance import AUTO_SETTLE_SEEN_PREFIX
from tests.gateway.test_local_desktop_identity import _connect
from tests.gateway.test_session_presence import _attach, _Client, _profiles, _report, _session

DAY = 86400.0
ON, OFF = "sessions:\n  auto_settle_days: 7\n", "sessions:\n  auto_settle_days: 0\n"


async def _owner(tmp_path, monkeypatch, config=ON):
    """The gateway that owns the profile's store, after its housekeeping looked at the idle settle's switch."""
    from gateway.run_profile_reconcile import idle_settle_switch_look

    conn = await _connect(tmp_path, monkeypatch, config=config)
    await asyncio.to_thread(idle_settle_switch_look)
    return conn


@pytest.fixture
def turn(monkeypatch):
    """Every submitted turn ends once ``may_end`` is set, which a test clears to hold it open: with its answer
    written, or, when ``fails``, with no row at all, as one over the model's context limit does."""
    turn = SimpleNamespace(may_end=asyncio.Event(), fails=False)
    turn.may_end.set()

    async def execute(owner, ref, row):
        await turn.may_end.wait()
        if turn.fails:
            raise RuntimeError("context length exceeded")
        store = authority_persistence(owner)
        target = store.bindings.receipt(ref.session_id).current_target
        await asyncio.to_thread(store.messages.append, SessionId(target), NewMessage(role="assistant", content="done"))
        owner.pending_results[row["admission_id"]] = {"result": {"final_response": "done", "completed": True}, "usage": {}}
        return "done"

    monkeypatch.setattr("gateway.session_finite.execute_finite_admission", execute)
    return turn


async def _shows(client, sessions, reading=None, idle=0, **extra):
    """A window at whose computer the user is shows *sessions*; *reading* is the one with the focus, None while the
    window is not the one in use. What an app that does not know the field sends is the same report without it."""
    reply = await _report(client, sessions, idle, **{"can_alert": True, **({"reading": reading} if reading else {}), **extra})
    assert reply.get("result") == {}, reply


async def _submit(client, sid, text="hello"):
    reply = await client.call("prompt.submit", session_id=sid, input_id=text, text=text)
    assert "result" in reply, reply


async def _turn_ends(conn, sid):
    await asyncio.wait_for(conn.authority.sessions[sid].task, 20)


async def _recorded(authority) -> None:
    """Every reading noted so far has been written, or dropped."""
    while (task := getattr(authority, "_reading_task", None)) is not None and not task.done():
        await task


async def _settled_a_month_on(conn) -> int:
    """How many chats the sweep settles once every one of them has been idle for the period."""
    await _recorded(conn.authority)
    result = session_retention.run_auto_settle(authority_persistence(conn.authority), 7, now=time.time() + 30 * DAY)
    assert "error" not in result, result
    return result["settled"]


async def _sightings(authority) -> dict[str, str]:
    await _recorded(authority)
    return {entry.key: entry.value for entry in authority_persistence(authority).state_meta.list_prefix(AUTO_SETTLE_SEEN_PREFIX)}


@pytest.mark.asyncio
async def test_a_chat_that_finished_with_nobody_at_it_stays_until_someone_reads_it(tmp_path, monkeypatch, turn):
    conn = await _owner(tmp_path, monkeypatch)
    sender, reader = _Client(conn), _Client(conn)
    try:
        sid = await _session(sender, "a")
        turn.may_end.clear()
        await _submit(sender, sid)
        # The sender leaves before the answer: it lands with no client attached.
        await sender.connection.close()
        turn.may_end.set()
        await _turn_ends(conn, sid)

        # CONTRACT: nothing says the answer was seen, so the chat is not settled however long it sits.
        assert await _settled_a_month_on(conn) == 0

        # Read later: a client opens the chat and its user is at it.
        await _attach(reader, sid)
        await _shows(reader, [sid], sid)
        assert await _settled_a_month_on(conn) == 1
    finally:
        await reader.connection.close()
        await sender.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("fails", [False, True], ids=["an answer", "a failure"])
async def test_a_turn_that_ends_while_its_chat_has_the_focus_needs_no_later_look(tmp_path, monkeypatch, turn, fails):
    conn = await _owner(tmp_path, monkeypatch)
    client = _Client(conn)
    try:
        sid = await _session(client, "a")
        await _attach(client, sid)
        await _submit(client, sid)
        await _turn_ends(conn, sid)
        turn.may_end.clear()
        turn.fails = fails
        await _submit(client, sid, "and then?")
        # The chat has the focus, its user at the computer, while the turn's end is still to come.
        await _shows(client, [sid], sid)
        turn.may_end.set()
        await _turn_ends(conn, sid)
        await _recorded(conn.authority)
        # The user moves on: no window reports this chat again.
        await _shows(client, [])

        assert await _settled_a_month_on(conn) == 1
    finally:
        await client.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("report", [
    {"can_alert": True},
    {"can_alert": False},
    {"can_alert": None},
    {"beside": True},
    {"reading": True, "idle_seconds": 600},
    {"reading": True, "away": True},
], ids=["a window in the background", "a minimised window", "a client that does not say", "a tab covered by another chat",
        "a user long gone from the computer", "a locked screen"])
async def test_a_report_that_puts_nobody_at_the_chat_is_not_a_reading(tmp_path, monkeypatch, turn, report):
    conn = await _owner(tmp_path, monkeypatch)
    client = _Client(conn)
    try:
        sid = await _session(client, "a")
        await _attach(client, sid)
        turn.may_end.clear()
        await _submit(client, sid)
        said = {"sessions": [] if report.get("away") else [sid], "idle_seconds": 0, "basis": "system",
                **{key: value for key, value in report.items() if key != "beside"}}
        if report.get("reading"):
            said["reading"] = sid
        if report.get("beside"):
            other = await _session(client, "b")
            await _attach(client, other)
            said.update(sessions=[sid, other], reading=other)

        # CONTRACT: unknown is not read, when the turn ends under such a report or when one comes after it.
        assert (await client.call("client.activity", **said)).get("result") == {}
        turn.may_end.set()
        await _turn_ends(conn, sid)
        assert await _settled_a_month_on(conn) == 0
        assert (await client.call("client.activity", **said)).get("result") == {}
        assert await _settled_a_month_on(conn) == 0
    finally:
        await client.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("connections", [1, 2], ids=["on one connection", "on two connections"])
async def test_of_two_chats_side_by_side_only_the_one_with_the_focus_is_read(tmp_path, monkeypatch, turn, connections):
    """The app marks the chat it is not focused on unread when that one finishes. Chats of two agents or two gateways
    come over a connection each, and each is told of its own chat only."""
    conn = await _owner(tmp_path, monkeypatch)
    clients = [_Client(conn) for _ in range(connections)]
    left, right = clients[0], clients[-1]
    try:
        finishing, beside = await _session(left, "a"), await _session(right, "b")
        await _attach(left, finishing)
        await _attach(right, beside)

        async def focus_on(sid):
            shown = {left: [finishing, beside]} if left is right else {left: [finishing], right: [beside]}
            for client, sessions in shown.items():
                await _shows(client, sessions, sid if sid in sessions else None)

        turn.may_end.clear()
        await _submit(left, finishing)
        await focus_on(beside)
        turn.may_end.set()
        await _turn_ends(conn, finishing)
        await focus_on(beside)
        assert await _settled_a_month_on(conn) == 0

        # CONTRACT: coming to it later is a reading.
        await focus_on(finishing)
        assert await _settled_a_month_on(conn) == 1
    finally:
        for client in clients:
            await client.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("fails", [False, True], ids=["an answer", "a failure"])
async def test_a_chat_read_before_its_turn_ended_waits_until_its_user_comes_back(tmp_path, monkeypatch, turn, fails):
    conn = await _owner(tmp_path, monkeypatch)
    client = _Client(conn)
    try:
        sid = await _session(client, "a")
        await _attach(client, sid)
        await _submit(client, sid)
        await _turn_ends(conn, sid)
        turn.may_end.clear()
        turn.fails = fails
        await _submit(client, sid, "and then?")
        await _shows(client, [sid], sid)
        await _recorded(conn.authority)
        # The window stays open on the chat, and the user goes to another app.
        await _shows(client, [sid])
        turn.may_end.set()
        await _turn_ends(conn, sid)

        # CONTRACT: what was read is what was there: not the answer that came since, nor a failure no row tells of.
        assert await _settled_a_month_on(conn) == 0

        await _shows(client, [sid], sid)
        assert await _settled_a_month_on(conn) == 1
    finally:
        await client.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
async def test_a_chat_read_on_another_device_is_read(tmp_path, monkeypatch, turn):
    conn = await _owner(tmp_path, monkeypatch)
    desk, phone = _Client(conn), _Client(conn)
    try:
        sid = await _session(desk, "a")
        await _attach(desk, sid)
        turn.may_end.clear()
        await _submit(desk, sid)
        # The first device keeps the chat open in a tab nobody is looking at: its window shows another view.
        await _shows(desk, [], idle=300)
        turn.may_end.set()
        await _turn_ends(conn, sid)

        # CONTRACT: a client that merely holds the chat open is not a reader.
        assert await _settled_a_month_on(conn) == 0

        await _attach(phone, sid)
        await _shows(phone, [sid], sid, idle=2)
        # CONTRACT: the record is the store's, so a reading on any device counts.
        assert await _settled_a_month_on(conn) == 1
    finally:
        await phone.connection.close()
        await desk.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
async def test_a_reading_over_a_shared_connection_counts_for_the_one_agent_whose_chat_it_is(tmp_path, monkeypatch):
    """A window's chats of several agents can share a socket, whose reports then name no session: ids are unique only
    per profile. The chat being read is named apart, and counts where this connection is attached to that id."""
    launch, beta, client = await _profiles(tmp_path, monkeypatch)
    try:
        for authority in (launch, beta):
            store = authority_persistence(authority)
            assert session_retention.run_auto_settle(store, 7) == {"settled": 0}
            store.messages.append(SessionId("s"), NewMessage(role="assistant", content="done"))
        assert "result" in await client.call("session.resume", session_id="s", profile="beta")
        await _shows(client, [], "s")
        assert [len(await _sightings(authority)) for authority in (launch, beta)] == [0, 1]

        # CONTRACT: an id that names a chat of each of two agents says of neither that it was read.
        read = await _sightings(beta)
        assert "result" in await client.call("session.resume", session_id="s")
        authority_persistence(beta).messages.append(SessionId("s"), NewMessage(role="assistant", content="and done"))
        await _shows(client, [], "s")
        assert [await _sightings(authority) for authority in (launch, beta)] == [{}, read]
    finally:
        await client.connection.close()


@pytest.mark.asyncio
async def test_a_reading_under_a_clock_that_ran_ahead_covers_no_later_answer(tmp_path, monkeypatch, turn):
    conn = await _owner(tmp_path, monkeypatch)
    client = _Client(conn)
    try:
        sid = await _session(client, "a")
        await _attach(client, sid)
        await _submit(client, sid)
        await _turn_ends(conn, sid)
        now = time.time
        with monkeypatch.context() as ahead:
            ahead.setattr(time, "time", lambda: now() + 10 * DAY)
            await _shows(client, [sid], sid)
            await _recorded(conn.authority)
        await _shows(client, [])
        # The clock is right again, and an answer comes that nobody is there for.
        await _submit(client, sid, "and then?")
        await _turn_ends(conn, sid)

        assert await _settled_a_month_on(conn) == 0
    finally:
        await client.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
async def test_a_store_that_keeps_a_reading_waiting_holds_up_neither_the_report_nor_the_turn(tmp_path, monkeypatch, turn):
    """The report shares its lane, which takes one request at a time, with Stop."""
    conn = await _owner(tmp_path, monkeypatch)
    client = _Client(conn)
    store = authority_persistence(conn.authority)
    free, write = threading.Event(), store.state_meta.set

    def write_once_free(key, value):
        if key.startswith(AUTO_SETTLE_SEEN_PREFIX):
            free.wait(20)
        write(key, value)

    monkeypatch.setattr(store.state_meta, "set", write_once_free)
    try:
        sid = await _session(client, "a")
        await _attach(client, sid)
        await _submit(client, sid)
        await _turn_ends(conn, sid)

        await asyncio.wait_for(_shows(client, [sid], sid), 5)
        await _submit(client, sid, "and then?")
        await asyncio.wait_for(_turn_ends(conn, sid), 5)

        free.set()
        assert await _settled_a_month_on(conn) == 1
    finally:
        free.set()
        await client.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
async def test_a_reading_recorded_late_does_not_cover_an_answer_that_came_once_the_user_had_left(tmp_path, monkeypatch, turn):
    conn = await _owner(tmp_path, monkeypatch)
    client = _Client(conn)
    store = authority_persistence(conn.authority)
    free, last_active = threading.Event(), store.sessions.last_active

    def read_once_free(session_id):
        free.wait(20)
        return last_active(session_id)

    monkeypatch.setattr(store.sessions, "last_active", read_once_free)
    try:
        sid = await _session(client, "a")
        await _attach(client, sid)
        turn.may_end.clear()
        await _submit(client, sid)
        await _shows(client, [sid], sid)
        await _shows(client, [sid])
        turn.may_end.set()
        await _turn_ends(conn, sid)
        free.set()

        assert await _settled_a_month_on(conn) == 0
    finally:
        free.set()
        await client.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("reading", [7, "", "x" * 257, ["a"]])
async def test_a_report_with_a_malformed_reading_is_refused(tmp_path, monkeypatch, reading):
    conn = await _connect(tmp_path, monkeypatch)
    client = _Client(conn)
    try:
        refused = await _report(client, [], 0, reading=reading)
        assert refused["error"]["code"] == 4001, refused
    finally:
        await client.connection.close()
        await conn.connection.close()


def test_a_reading_stands_until_the_next_report_an_away_or_a_detach():
    from gateway.session_presence import ClientPresence

    presence = ClientPresence()

    def reads(at=100.0):
        presence.reported(["s", "t"], at, "system", True, reported_at=at, reading="s")
        assert (presence.reading("s", at + 5), presence.reading("t", at + 5)) == (5.0, None)

    reads()
    # An older report that arrives late changes nothing.
    presence.reported(["t"], 99.0, "system", True, reported_at=99.0, reading="t")
    assert presence.reading("s", 105.0) == 5.0
    presence.reported(["s"], 106.0, "system", True, reported_at=106.0)
    assert presence.reading("s", 107.0) is None
    reads(110.0)
    presence.clear(reported_at=111.0)
    assert presence.reading("s", 112.0) is None
    reads(120.0)
    # Not attached to it any more: the id may come to name another agent's chat.
    presence.forget_report("s")
    assert presence.reading("s", 121.0) is None


@pytest.mark.asyncio
async def test_with_the_sweep_off_nothing_is_recorded(tmp_path, monkeypatch, turn):
    conn = await _owner(tmp_path, monkeypatch, config=OFF)
    client = _Client(conn)
    try:
        sid = await _session(client, "a")
        await _attach(client, sid)
        await _shows(client, [sid], sid)
        await _submit(client, sid)
        await _turn_ends(conn, sid)
        await _shows(client, [sid], sid)

        assert await _sightings(conn.authority) == {}
    finally:
        await client.connection.close()
        await conn.connection.close()


@pytest.mark.asyncio
async def test_a_reading_leaves_the_unread_flag_alone_and_is_written_once_per_answer(tmp_path, monkeypatch, turn):
    conn = await _owner(tmp_path, monkeypatch)
    client = _Client(conn)
    store = authority_persistence(conn.authority)
    writes, write = [], store.state_meta.set
    monkeypatch.setattr(store.state_meta, "set", lambda key, value: (writes.append(key), write(key, value)))
    try:
        sid = await _session(client, "a")
        await _attach(client, sid)
        await _submit(client, sid)
        await _turn_ends(conn, sid)
        # The window keeps reporting the chat while its user stays at it, with nothing new to read.
        for _ in range(3):
            await _shows(client, [sid], sid)
            await _recorded(conn.authority)

        [key] = await _sightings(conn.authority)
        assert writes.count(key) == 1
        # CONTRACT: every client's unread state is what it was: the chat was never tracked, and still is not.
        target = store.bindings.receipt(sid).current_target
        assert store.sessions.get(SessionId(target)).last_read_at is None
        assert store.sessions.summary(SessionId(target), compact_rows=True).unread is False
    finally:
        await client.connection.close()
        await conn.connection.close()
