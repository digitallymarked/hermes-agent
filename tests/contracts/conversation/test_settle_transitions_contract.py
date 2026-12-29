"""Contract: each settle and reopen of a chat has a number of its own, and that number, not a clock, decides what a later
edit may take back. New activity ends the last one, whatever either clock says."""
from __future__ import annotations

import itertools
import time

import pytest
from hypothesis import settings
from hypothesis import strategies as st
from hypothesis.stateful import RuleBasedStateMachine, invariant, precondition, rule, run_state_machine_as_test

from persistence import AuthorityRefusal, SessionId
from persistence.authority import runtime as rt
from persistence.conversation.lineage import CompressionChild
from persistence.conversation.messages import ConversationRequest, NewMessage, ReplaceMode, TranscriptRead, TranscriptView
from persistence.conversation.sessions import NewSession, SessionListEntry, SessionOrder, SessionQuery
from session_rules.turns import TODO_INJECTION_HEADER
from tests.contracts.conversation.test_local_lineage_contract import _compress, _local, _reset

HOUR = 3600.0
TASKS = f"{TODO_INJECTION_HEADER}\n- [ ] one thing is left to do"


def _message(text):
    return NewMessage(role="user", content=text)


def _say(store, sid, text="one more thing"):
    store.messages.append(SessionId(sid), _message(text))


def _chat(store, sid, **fields):
    store.sessions.create(NewSession(session_id=SessionId(sid), source="desktop", **fields))
    _say(store, sid, f"hello {sid}")


def _shortened(store, sid):
    """What a compaction leaves of a chat: a summary, its last message as it was, and the tasks that were open."""
    rows = store.messages.read_conversation(SessionId(sid), ConversationRequest(include_row_ids=True))
    kept = [row for row in rows if row.content != TASKS][-1]
    return [NewMessage(role="user", content="summary", compressed_summary=True), NewMessage.from_live(kept.as_openai_message()),
            _message(TASKS)]


def _publish(store, parent, child):
    store.lineage.publish_compression_child(
        SessionId(parent), CompressionChild(session_id=SessionId(child), source="desktop"), _shortened(store, parent),
        require_compression_lease=False)


def _restore(store, exports):
    """Import what was exported, its segments in the order they are given in."""
    result = store.maintenance.import_sessions(
        [{**export.session.as_dict(), "messages": [message.as_wire_row() for message in export.messages]} for export in exports])
    assert (result.imported, result.detached) == (len(exports), 0)


def _shelf(store):
    """The chats in Settled, by the id their row has."""
    entries = store.sessions.list_sessions(SessionQuery(order=SessionOrder.LAST_ACTIVE, settled="only"))
    return {str(entry.session.session_id) for entry in entries}


def _open(store):
    entries = store.sessions.list_sessions(SessionQuery(order=SessionOrder.LAST_ACTIVE, settled="exclude"))
    return {str(entry.session.session_id) for entry in entries}


class Editor:
    """Sidebar edits as another window makes them: each on a fresh revision, its receipt back."""

    def __init__(self, store) -> None:
        self.store = store
        self.epoch = store.runtime.begin_epoch(instance_id="settle")
        self._requests = itertools.count()

    def __call__(self, sid, **flags):
        return self.store.runtime.mutate(
            self.epoch, principal_id="p", session_id=sid, request_id=f"r{next(self._requests)}",
            expected_revision=self.store.sessions.get(SessionId(sid)).runtime_revision, command=rt.Sidebar(**flags),
            owner=None).result

    def turn(self, sid, target=None):
        """A turn from its admission to its end; its words go to ``target``, the segment the chat has come to."""
        epoch, sid = self.epoch, SessionId(sid)
        admitted, _ = self.store.admissions.admit(
            epoch=epoch, principal_id="p", session_id=sid, request_id=f"turn{next(self._requests)}", payload={"text": "go"})
        claimed = self.store.admissions.claim(epoch=epoch, session_id=sid)
        _say(self.store, target or sid, "go")
        self.store.admissions.settle(epoch=epoch, admission_id=admitted.admission_id, generation=claimed.generation,
                                     outcome="completed")


@pytest.fixture
def store(backend, scope_a):
    return backend.open(scope_a)


@pytest.fixture
def edit(store):
    return Editor(store)


@pytest.fixture
def clock(monkeypatch):
    """Sets the gateway's clock ahead of the real one, or back to it."""
    real, ahead = time.time, [0.0]
    monkeypatch.setattr("time.time", lambda: real() + ahead[0])

    def set_ahead(seconds):
        ahead[0] = seconds

    return set_ahead


@pytest.fixture
def still(monkeypatch):
    """A clock that stands: everything happens in one instant."""
    now = time.time()
    monkeypatch.setattr("time.time", lambda: now)


def _replace(store, edit, sid):
    store.messages.replace_transcript(SessionId(sid), [_message("said again")], ReplaceMode.ARCHIVE_DROPPED)


SPEAK = {
    "a message": lambda store, edit, sid: _say(store, sid),
    "a batch": lambda store, edit, sid: store.messages.append_batch(SessionId(sid), [_message("one"), _message("two")]),
    "a rewrite": _replace,
    "a note between turns": lambda store, edit, sid: store.messages.append_completion_note(
        SessionId(sid), "adm-1", "job finished", "completion_note", {}),
    "a turn that waits": lambda store, edit, sid: store.admissions.admit(
        epoch=edit.epoch, principal_id="p", session_id=SessionId(sid), request_id="turn", payload={"text": "go"}),
}


# ── new activity ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize("speak", SPEAK.values(), ids=SPEAK)
def test_new_activity_brings_a_chat_back_though_the_clock_ran_ahead_as_it_was_settled(store, edit, clock, speak):
    _chat(store, "chat")
    clock(HOUR)
    edit("chat", settled=True)
    clock(0.0)  # put right again

    speak(store, edit, "chat")
    # CONTRACT: the chat is back at once, and stays back once the clock has come to where it was as it was settled.
    for ahead in (0.0, 2 * HOUR):
        clock(ahead)
        assert (_open(store), _shelf(store)) == ({"chat"}, set())
    assert store.sessions.get(SessionId("chat")).settled_at is None


def test_a_message_moved_to_a_settled_chat_s_queue_brings_it_back(store, edit, clock):
    _chat(store, "old")
    _chat(store, "new")
    store.admissions.admit(epoch=edit.epoch, principal_id="p:1", session_id=SessionId("old"), request_id="turn", payload={"text": "go"})
    clock(HOUR)
    edit("new", settled=True)
    clock(0.0)

    store.admissions.rehome_queued(epoch=edit.epoch, old_session_id=SessionId("old"), new_session_id=SessionId("new"), principal_prefix="p:")

    assert _open(store) == {"old", "new"}


def test_a_message_to_the_newest_segment_brings_back_a_chat_that_was_compressed(store, edit, clock):
    _chat(store, "root")
    _publish(store, "root", "tip")
    clock(HOUR)
    edit("tip", settled=True)
    clock(0.0)
    assert _shelf(store) == {"tip"}

    _say(store, "tip")

    assert _open(store) == {"tip"}
    assert [store.sessions.get(SessionId(sid)).settled_at for sid in ("root", "tip")] == [None, None]


def test_a_turn_sent_to_a_chat_that_was_reset_and_compressed_brings_it_back(store, edit, clock):
    # A local chat keeps the id it was created with as its queue's, whatever segment the lists show.
    owner, binding = _local(store, edit.epoch, "req")
    _reset(store, edit.epoch, owner, "after-reset", binding)
    _compress(store, edit.epoch, owner, "after-reset", "tip", binding)
    _say(store, "tip", "hello")
    clock(HOUR)
    edit("tip", settled=True)
    clock(0.0)
    assert _shelf(store) == {"tip"}

    SPEAK["a turn that waits"](store, edit, owner)

    assert _open(store) == {"tip"}


def test_what_is_no_activity_leaves_a_chat_settled(store, edit):
    _chat(store, "chat")
    settled = edit("chat", settled=True)
    for flags in ({"unread": False}, {"unread": True}, {"title": "A name"}, {"hidden": False}, {"pinned": False}):
        edit("chat", **flags)
    store.messages.compact(SessionId("chat"), [_message("summary")])

    assert _shelf(store) == {"chat"}
    # CONTRACT: none of these is a settle or a reopen, so the number still names the one there was.
    assert store.sessions.get(SessionId("chat")).settle_revision == settled["settle_revision"]
    assert edit("chat", settled=False, settle_revision=settled["settle_revision"])["settled_changed"] is True


def test_compression_hands_the_mark_and_its_number_on(store, edit):
    _chat(store, "root")
    settled = edit("root", settled=True)
    _publish(store, "root", "tip")

    assert _shelf(store) == {"tip"}
    root, tip = (store.sessions.get(SessionId(sid)) for sid in ("root", "tip"))
    assert (tip.settled_at, tip.settle_revision) == (root.settled_at, settled["settle_revision"])
    # CONTRACT: the undo offered before the chat moved on to another segment still takes that settle back.
    assert edit("tip", settled=False, settle_revision=settled["settle_revision"])["settled_changed"] is True
    assert _open(store) == {"tip"}


def test_a_listed_row_says_when_its_chat_was_settled_only_while_it_is(store, edit):
    for sid, tip in (("root", "settled"), ("used", "used-tip")):
        _chat(store, sid)
        edit(sid, settled=True)
        _publish(store, sid, tip)
    # What a writer that knows nothing of settling, such as an earlier version on the same file, leaves in place.
    store.sessions.touch_activity(SessionId("used"), time.time() + HOUR)
    assert store.sessions.get(SessionId("used-tip")).settled_at is not None

    listed = {
        str(entry.session.session_id): entry.session.settled_at
        for order in SessionOrder for entry in store.sessions.list_sessions(SessionQuery(order=order), compact_rows=True)}
    single = {sid: store.sessions.summary(SessionId(sid)).session.settled_at for sid in ("settled", "used", "used-tip")}
    exported = {sid: store.maintenance.export_session(SessionId(sid)).session.settled_at for sid in single}
    for rows in (listed, single, exported):
        # CONTRACT: a client asks no more than this, so it cannot come to another answer than the lists. Nor does it
        # matter which segment of the chat is read, and which one the activity was in.
        assert (rows["settled"] is None, rows["used-tip"], rows.get("used")) == (False, None, None)


@pytest.mark.parametrize("marker", ["_branched_from", "_reset_from"])
def test_a_branch_of_a_settled_chat_is_a_chat_of_its_own(store, edit, marker):
    _chat(store, "origin")
    edit("origin", settled=True)
    child = CompressionChild(session_id=SessionId("branch"), source="desktop", model_config={marker: "origin"})
    store.lineage.publish_compression_child(SessionId("origin"), child, [_message("copied")], require_compression_lease=False)

    branch = store.sessions.get(SessionId("branch"))
    # CONTRACT: a reset goes on with the same chat, started over: under the next number, and used since.
    assert (branch.settled_at, branch.settle_revision) == (None, -2 if marker == "_reset_from" else 0)


# ── the number ────────────────────────────────────────────────────────────────


def test_every_settle_and_reopen_has_a_number_no_other_has(store, edit, still):
    _chat(store, "root")
    numbers = [edit("root", settled=settled)["settle_revision"] for settled in (True, False, True)]
    # CONTRACT: also over a compression, whose segment starts with counters of its own, and after new activity.
    _publish(store, "root", "tip")
    numbers.append(edit("tip", settled=False)["settle_revision"])
    _say(store, "tip")
    numbers += [edit("tip", settled=settled)["settle_revision"] for settled in (True, False)]

    assert len(set(numbers)) == 6
    # CONTRACT: an edit that finds the chat as asked is no settle and no reopen: it answers with the last one's number.
    again = edit("tip", settled=False)
    assert (again["settled_changed"], again["settle_revision"]) == (False, numbers[-1])


def test_an_undo_takes_back_the_settle_it_names_though_another_was_made_in_the_same_instant(store, edit, still):
    _chat(store, "chat")
    mine = edit("chat", settled=True)
    edit("chat", settled=False)
    theirs = edit("chat", settled=True)
    assert theirs["settled_at"] == mine["settled_at"]

    undone = edit("chat", settled=False, settle_revision=mine["settle_revision"])
    # CONTRACT: the answer is the chat as it is now, with the number to name it by.
    assert undone == {**undone, "settled": True, "settled_changed": False, "settled_at": theirs["settled_at"],
                      "settle_revision": theirs["settle_revision"]}
    assert _shelf(store) == {"chat"}

    assert edit("chat", settled=False, settle_revision=theirs["settle_revision"])["settled_changed"] is True
    assert _open(store) == {"chat"}


def test_an_undo_of_a_reopen_settles_only_a_chat_nothing_has_happened_to_since(store, edit):
    since = {
        "nothing": lambda sid: None, "read": lambda sid: edit(sid, unread=False),
        "settled-and-reopened": lambda sid: [edit(sid, settled=settled) for settled in (True, False)],
        "message": lambda sid: _say(store, sid), "turn": edit.turn,
        "turn-in-the-next-segment": lambda sid: [_publish(store, sid, f"{sid}-tip"), edit.turn(sid, f"{sid}-tip")],
    }
    for sid, happen in since.items():
        _chat(store, sid)
        edit(sid, settled=True)
        reopened = edit(sid, settled=False)
        happen(sid)
        tip = store.lineage.tip(SessionId(sid))
        undone = edit(tip, settled=True, settle_revision=reopened["settle_revision"])
        assert undone["settled_changed"] is (sid in ("nothing", "read")), sid

    assert _shelf(store) == {"nothing", "read"}


def test_reopening_takes_off_the_settle_the_row_showed_and_no_newer_one(store, edit, still):
    _chat(store, "chat")
    edit("chat", settled=True)
    [listed] = store.sessions.list_sessions(SessionQuery(order=SessionOrder.LAST_ACTIVE, settled="only"), compact_rows=True)
    shown = listed.session.settle_revision
    edit("chat", settled=False)
    edit("chat", settled=True)

    assert edit("chat", settled=False, settle_revision=shown)["settled_changed"] is False
    assert _shelf(store) == {"chat"}


@pytest.mark.parametrize("number", [0, -3])
def test_a_settle_of_an_earlier_build_is_reopened_by_the_number_the_row_shows(backend, scope_a, store, edit, number):
    # One from before settles had numbers has 0, and one that such a build made since has the last number, which had ended.
    _chat(store, "chat")
    backend.scope_store(scope_a)["sessions"]["chat"].update(settled_at=time.time() + 1, settle_revision=number)
    asked = _ask(_row(store), settled=False)
    assert (asked["settle_revision"], edit("chat", **asked)["settled_changed"]) == (number, True)

    edit("chat", settled=True)
    # CONTRACT: that number is a number all the same: it names no settle that was made after it.
    assert edit("chat", **asked)["settled_changed"] is False
    assert _shelf(store) == {"chat"}


# ── settle, and the pin with it ───────────────────────────────────────────────


def test_settling_takes_the_pin_off_and_its_undo_puts_it_back_in_one_write_each(store, edit):
    _chat(store, "kept")
    edit("kept", pinned=True)

    settled = edit("kept", settled=True, pinned=False)
    assert (settled["settled_changed"], _shelf(store)) == (True, {"kept"})

    undone = edit("kept", settled=False, pinned=True, settle_revision=settled["settle_revision"])
    kept = store.sessions.get(SessionId("kept"))
    assert (undone["settled_changed"], kept.settled_at, kept.pinned) == (True, None, True)


def test_a_settle_says_whether_it_was_the_one_to_take_the_pin_off(store, edit):
    for sid in ("kept", "let-go"):
        _chat(store, sid)
        edit(sid, pinned=True)
    # Someone else takes this one off, and the row that is settled still shows it.
    edit("let-go", pinned=False)

    # CONTRACT: an undo puts a pin back only where this says so. An edit that moves nothing takes nothing off either.
    for sid, unpinned in (("kept", True), ("kept", False), ("let-go", False)):
        assert edit(sid, settled=True, pinned=False)["unpinned"] is unpinned
    assert edit("kept", settled=False, pinned=True)["unpinned"] is False


def test_an_undo_that_comes_too_late_leaves_the_pin_alone_too(store, edit):
    since = {
        "settled-again": lambda sid: [edit(sid, settled=False), edit(sid, settled=True)],
        "used": lambda sid: _say(store, sid), "archived": lambda sid: edit(sid, archived=True),
        "pinned-and-unpinned": lambda sid: [edit(sid, pinned=True), edit(sid, pinned=False)],
    }
    for sid, happen in since.items():
        _chat(store, sid)
        edit(sid, pinned=True)
        settled = edit(sid, settled=True, pinned=False)
        happen(sid)
        before = store.sessions.get(SessionId(sid))

        undone = edit(sid, settled=False, pinned=True, settle_revision=settled["settle_revision"])

        # CONTRACT: all of the edit hangs on the settle it names, so none of it is applied.
        assert undone["settled_changed"] is False, sid
        assert store.sessions.get(SessionId(sid)) == before, sid


def test_a_refused_settle_leaves_the_pin_on(store, edit):
    _chat(store, "busy")
    edit("busy", pinned=True)
    SPEAK["a turn that waits"](store, edit, "busy")
    before = store.sessions.get(SessionId("busy"))

    with pytest.raises(AuthorityRefusal, match="^session_busy$"):
        edit("busy", settled=True, pinned=False)

    assert store.sessions.get(SessionId("busy")) == before


# ── settle, as the chat was seen ──────────────────────────────────────────────


def _one_segment(store, edit):
    _chat(store, "chat")
    return "chat", "chat"


def _compressed(store, edit):
    _chat(store, "root")
    _publish(store, "root", "tip")
    return "root", "tip"


def _after_a_reset(store, edit):
    owner, binding = _local(store, edit.epoch, "req")
    _say(store, owner, "hello")
    _reset(store, edit.epoch, owner, "after-reset", binding)
    return owner, "after-reset"


def _compressed_after_a_reset(store, edit):
    owner, binding = _local(store, edit.epoch, "req")
    _reset(store, edit.epoch, owner, "after-reset", binding)
    _compress(store, edit.epoch, owner, "after-reset", "tip", binding)
    return owner, "tip"


#: How a chat came to its segments. Its turns go to the first, and its row has the id of the last.
CHATS = {"one segment": _one_segment, "compressed": _compressed, "reset": _after_a_reset,
         "reset, then compressed": _compressed_after_a_reset}


def _row(store):
    """The one chat's row, which tells the same of it in the list and read on its own."""
    [listed] = store.sessions.list_sessions(SessionQuery(order=SessionOrder.LAST_ACTIVE, include_archived=True), compact_rows=True)
    single = store.sessions.summary(listed.session.session_id)
    assert (single.last_message_id, single.session.settle_revision) == (listed.last_message_id, listed.session.settle_revision)
    return listed


def _look(store):
    return _row(store).last_message_id


def _membership(project):
    """What a row's ``project_id`` says of its chat, as an edit names it."""
    return rt.ProjectMembership("auto" if project is None else "assigned" if project else "detached", project or None)


def _ask(row, settled=True):
    """The settle or reopen of a chat as someone asks for it who sees this row of it, among those of a project."""
    asked = {"settled": settled, "settle_revision": row.session.settle_revision, "seen_project": _membership(row.session.project_id)}
    return {**asked, "seen_message_id": row.last_message_id or 0} if settled else asked


@pytest.mark.parametrize("build", CHATS.values(), ids=CHATS)
def test_a_chat_that_was_settled_and_reopened_since_it_was_seen_stays_open(store, edit, build):
    _owner, tip = build(store, edit)
    _say(store, tip)
    asked = _ask(_row(store))
    for settled in (True, False):
        edit(tip, settled=settled)

    late = edit(tip, **asked)
    # CONTRACT: nothing was said in it since, and yet it is not the chat that was seen: someone took it back.
    assert (late["settled"], late["settled_changed"], _open(store)) == (False, False, {tip})
    assert edit(tip, **_ask(_row(store)))["settled_changed"] is True


@pytest.mark.parametrize("named_by", ["the first segment", "the new one"])
def test_a_chat_that_was_settled_and_reopened_since_it_was_seen_stays_open_past_a_reset_too(store, edit, named_by):
    owner, binding = _local(store, edit.epoch, "req")
    _say(store, owner)
    asked = _ask(_row(store))
    for settled in (True, False):
        edit(owner, settled=settled)
    _reset(store, edit.epoch, owner, "after-reset", binding)

    late = edit(owner if named_by == "the first segment" else "after-reset", **asked)
    # CONTRACT: the new segment is the same chat, and goes on with its number: no edit from before can name it again.
    assert (late["settled"], late["settled_changed"], _shelf(store)) == (False, False, set())
    _say(store, "after-reset")
    assert edit(owner, **_ask(_row(store)))["settled_changed"] is True


@pytest.mark.parametrize("resets", [1, 2])
@pytest.mark.parametrize("before", ["never settled", "reopened", "reopened, then used", "reopened, then compressed"])
def test_a_chat_that_was_started_over_since_it_was_seen_is_left_as_it_is(store, edit, before, resets):
    owner, binding = _local(store, edit.epoch, "req")
    _say(store, owner)
    tip = owner
    if before != "never settled":
        edit(owner, settled=True)
        edit(owner, settled=False)
    if before == "reopened, then used":
        _say(store, owner)
    if before == "reopened, then compressed":
        _compress(store, edit.epoch, owner, owner, "compressed", binding)
        tip = "compressed"
    asked = _ask(_row(store))
    for index in range(resets):
        _reset(store, edit.epoch, tip, f"reset-{index}", binding)
        tip = f"reset-{index}"
    edit(tip, pinned=True)

    late = edit(owner, **asked, pinned=False)
    # CONTRACT: nothing is said in the new segment yet, and still it is not what was seen: the reset has a number of its own.
    assert (late["settled_changed"], late["unpinned"], _shelf(store)) == (False, False, set())
    assert store.sessions.get(SessionId(tip)).pinned
    _say(store, tip)
    fresh = edit(owner, **_ask(_row(store)), pinned=False)
    assert (fresh["settled_changed"], fresh["unpinned"]) == (True, True)


@pytest.mark.parametrize("compressed", [False, True])
@pytest.mark.parametrize("last_first", [False, True])
def test_the_number_of_a_reset_stays_with_the_chat_that_is_restored(store, edit, backend, scope_b, last_first, compressed):
    owner, binding = _local(store, edit.epoch, "req")
    _say(store, owner)
    edit(owner, settled=True)
    _reset(store, edit.epoch, owner, "after-reset", binding)
    _say(store, "after-reset")
    segments = [owner, "after-reset"]
    if compressed:
        _compress(store, edit.epoch, owner, "after-reset", "tip", binding)
        segments.append("tip")
    assert _row(store).session.settle_revision == -2
    exports = [store.maintenance.export_session(SessionId(name)) for name in segments]
    copy = backend.open(scope_b)
    _restore(copy, exports[::-1] if last_first else exports)

    # CONTRACT: whichever segment comes last, the next settle has a number that neither the settle nor the reset had.
    assert Editor(copy)(segments[-1], settled=True)["settle_revision"] == 3


def test_the_same_request_again_is_told_what_it_did_and_never_does_it_late(store, edit):
    def settle(request, revision):
        return store.runtime.mutate(
            edit.epoch, principal_id="p", session_id="chat", request_id=request, expected_revision=revision,
            command=rt.Sidebar(settled=True, settle_revision=0, seen_message_id=seen, pinned=False), owner=None).result

    _chat(store, "chat")
    edit("chat", pinned=True)
    seen, revision = _look(store), store.sessions.get(SessionId("chat")).runtime_revision
    first = settle("mine", revision)
    # CONTRACT: a window whose answer was lost learns from this that the settle and the pin that went with it are its own.
    assert (first["settled_changed"], first["unpinned"]) == (True, True)
    assert settle("mine", revision) == first
    # CONTRACT: one that never arrived is refused by then, and the settle that someone else has made stays theirs.
    with pytest.raises(AuthorityRefusal, match="^revision_conflict$"):
        settle("theirs came first", revision)
    assert _shelf(store) == {"chat"}


@pytest.mark.parametrize(("was", "now"), [("web", "other"), ("web", None), ("web", ""), (None, "web"), (None, "")])
def test_a_chat_that_was_seen_in_a_project_is_settled_and_reopened_only_while_it_is_there(store, edit, was, now):
    _chat(store, "chat")
    edit("chat", project_membership=_membership(was))
    for settled in (True, False):
        asked = _ask(_row(store), settled)
        edit("chat", project_membership=_membership(now))
        before = store.sessions.get(SessionId("chat"))

        left = edit("chat", **asked)
        # CONTRACT: also where it was there by its folder, and someone has taken it out of that by hand.
        assert (left["settled"], left["settled_changed"]) == (not settled, False)
        assert store.sessions.get(SessionId("chat")) == before

        edit("chat", project_membership=_membership(was))
        assert edit("chat", **asked)["settled_changed"] is True


def test_the_id_of_a_segment_that_a_reset_left_stands_for_the_chat_as_it_is_listed(store, edit):
    owner, tip = _after_a_reset(store, edit)
    _say(store, tip)
    edit(tip, pinned=True)
    # CONTRACT: the flags that count are those of the row in the lists, and what is written is written there.
    with pytest.raises(AuthorityRefusal, match="^session_pinned$"):
        edit(owner, settled=True)
    settled = edit(owner, settled=True, pinned=False)
    assert (settled["unpinned"], _shelf(store)) == (True, {tip})

    edit(tip, archived=True)
    assert edit(owner, settled=False, settle_revision=settled["settle_revision"])["settled_changed"] is False
    edit(tip, archived=False)
    assert _shelf(store) == {tip}


@pytest.mark.parametrize("build", CHATS.values(), ids=CHATS)
def test_a_chat_is_settled_as_it_was_seen_and_not_once_more_was_said_in_it(store, edit, build):
    owner, tip = build(store, edit)
    news = {**SPEAK, "a turn": lambda store, edit, sid: edit.turn(owner, sid)}
    del news["a turn that waits"]  # that one runs, and is refused for it
    edit.turn(owner, tip)

    for what, speak in news.items():
        seen = _look(store)
        speak(store, edit, tip)
        refused = edit(tip, settled=True, seen_message_id=seen)
        # CONTRACT: the chat stays open whichever of its segments counts the turn, or if none does.
        assert (refused["settled"], refused["settled_changed"]) == (False, False), what
        assert _open(store) == {tip}, what

    assert edit(tip, settled=True, seen_message_id=_look(store))["settled_changed"] is True


@pytest.mark.parametrize("build", CHATS.values(), ids=CHATS)
def test_what_says_nothing_in_a_chat_leaves_it_to_be_settled_as_it_was_seen(store, edit, build):
    owner, tip = build(store, edit)
    edit.turn(owner, tip)
    for settled in (True, False):
        edit(tip, settled=settled)
    asked = _ask(_row(store))

    for flags in ({"unread": False}, {"title": "A name"}, {"pinned": True}, {"pinned": False}, {"hidden": False}):
        edit(tip, **flags)
    # The model is told of a change of itself in a message of its own, after which the last reopen cannot be taken back.
    store.messages.append(SessionId(tip), NewMessage(role="user", content="another model", display_kind="model_switch"))
    store.messages.compact(SessionId(tip), _shortened(store, tip))
    _publish(store, tip, "next")
    assert edit("next", settled=True, settle_revision=asked["settle_revision"])["settled_changed"] is False

    assert edit("next", **asked)["settled_changed"] is True
    # CONTRACT: what is said in the segment that came of it is news all the same.
    edit("next", settled=False)
    _say(store, "next")
    assert edit("next", settled=True, seen_message_id=asked["seen_message_id"])["settled_changed"] is False


@pytest.mark.parametrize("order", [(0, 1), (1, 0)], ids=["oldest first", "newest first"])
def test_an_imported_chat_is_settled_as_it_was_seen_whichever_of_its_segments_came_first(store, backend, scope_b, order):
    # An export has the newest segment first, and an import numbers the messages as they come.
    _chat(store, "root")
    _say(store, "root")
    _publish(store, "root", "tip")
    segments = store.maintenance.export_session_lineage(SessionId("tip")).segments
    copy = backend.open(scope_b)
    _restore(copy, [segments[place] for place in order])
    edit, seen = Editor(copy), _look(copy)

    assert edit("tip", settled=True, seen_message_id=seen)["settled_changed"] is True

    edit("tip", settled=False)
    _say(copy, "tip")
    assert edit("tip", settled=True, seen_message_id=seen)["settled_changed"] is False


def test_a_chat_with_no_message_is_settled_as_long_as_it_has_none(store, edit):
    store.sessions.create(NewSession(session_id=SessionId("spoken"), source="desktop"))
    assert _look(store) is None
    assert edit("spoken", settled=True, seen_message_id=0)["settled_changed"] is True

    edit("spoken", settled=False)
    _say(store, "spoken")
    assert edit("spoken", settled=True, seen_message_id=0)["settled_changed"] is False


@pytest.mark.parametrize("flags", [
    {"settled": True, "pinned": True}, {"settled": True, "archived": True},
    {"settle_revision": 1}, {"seen_message_id": 1}, {"settled": False, "seen_message_id": 1}, {"settled": True, "seen_message_id": -1},
    {"settled": False, "settle_revision": 1.0}, {"settled": False, "settle_revision": True}, {"seen_project": rt.ProjectMembership("auto")},
    {"settled": False, "settle_revision": 1, "title": "Another"}, {"settled": False, "seen_project": rt.ProjectMembership("auto"), "title": "Another"},
])
def test_an_edit_that_contradicts_itself_is_refused_whole(store, edit, flags):
    _chat(store, "chat")
    before = store.sessions.get(SessionId("chat"))

    with pytest.raises(AuthorityRefusal, match="^invalid_params$"):
        edit("chat", **flags)

    assert store.sessions.get(SessionId("chat")) == before


# ── any order of all of it ────────────────────────────────────────────────────


class SettleMachine(RuleBasedStateMachine):
    """One chat under any order of settles, reopens, undos, messages, turns, pins, archives, moves between projects,
    compressions, resets, restores, changes of its settings and clock jumps, against what a person saw happen.
    ``backend_factory`` and ``patch`` are set by the test."""

    backend_factory = None
    patch = None
    scope = None

    def __init__(self) -> None:
        super().__init__()
        self.now = 1_900_000_000.0
        self.patch.setattr("time.time", self._tick)
        self._open_a_store()
        #: Of a chat that was made here, until it is restored: a copy is no local chat.
        owner, self.binding = _local(self.store, self.edit.epoch, "req")
        self.segments = [str(owner)]
        self.settled = self.pinned = self.archived = False
        self.project: str | None = None
        self.said = self.turns = self.resets = 0
        #: The receipts of every settle and reopen, whose undo can come at any time after; and which still stands.
        self.receipts: list[tuple[int, bool]] = []
        self.stands: int | None = None
        #: Each time the person saw the chat's row: the row, and what had come of the chat by then.
        self.looks: list[tuple[SessionListEntry, tuple[int, int, str | None]]] = []
        self.speak()
        self.run_a_turn()

    def _tick(self) -> float:
        self.now += 0.001
        return self.now

    def _open_a_store(self) -> None:
        self.assembly = self.backend_factory()
        self.store = self.assembly.__enter__().open(self.scope)
        self.edit = Editor(self.store)

    def teardown(self) -> None:
        self.assembly.__exit__(None, None, None)

    @property
    def tip(self) -> str:
        return self.segments[-1]

    @property
    def come_to(self) -> tuple[int, int, str | None]:
        """How much was said in the chat, how often it was settled or reopened, and where it is filed."""
        return self.said + self.turns, len(self.receipts), self.project

    def _moved(self, settled: bool, receipt, expected: bool) -> None:
        assert (receipt["settled_changed"], receipt["unpinned"]) == (expected, expected and settled and self.pinned)
        if expected:
            self.settled, self.stands = settled, receipt["settle_revision"]
            assert self.stands not in [number for number, _ in self.receipts]
            self.receipts.append((self.stands, settled))
            self.look()
        assert receipt["settled"] is self.settled

    @rule(seconds=st.sampled_from([-90_000.0, -5.0, 5.0, 90_000.0]))
    def set_clock(self, seconds: float) -> None:
        self.now += seconds

    @rule()
    def speak(self) -> None:
        self.said += 1
        _say(self.store, self.tip, f"message {self.said}")
        self.settled, self.stands = False, None
        self.look()

    @rule()
    def run_a_turn(self) -> None:
        self.turns += 1
        self.edit.turn(self.segments[0], self.tip)
        self.settled, self.stands = False, None
        self.look()

    @rule()
    def look(self) -> None:
        self.looks.append((_row(self.store), self.come_to))

    @rule(back=st.integers(1, 3), settled=st.booleans(), moves=st.sampled_from([0, 0, 1, 2]), project=st.sampled_from(["as is", "as is", None, "", "web"]))
    def act_as_seen(self, back: int, settled: bool, moves: int = 0, project: str | None = "as is") -> None:
        """By a row that the person saw some time ago, whatever others have done with the chat since."""
        row, seen = self.looks[-back:][0]
        for _ in range(moves):
            self.reopen() if self.settled else self.settle(unpins=True)
        if project != "as is":
            self.edit(self.tip, project_membership=_membership(project))
            self.project = project
        before = self.store.sessions.get(SessionId(self.tip))
        takes = seen == self.come_to and settled is not self.settled and not self.archived
        flags = {"pinned": False} if settled else {}
        self._moved(settled, self.edit(self.tip, **_ask(row, settled), **flags), takes)
        if takes:
            self.pinned = self.pinned and not settled
        else:
            assert self.store.sessions.get(SessionId(self.tip)) == before

    @precondition(lambda self: self.binding)
    @rule(model=st.sampled_from(["m1", "m2"]))
    def open_after_its_settings_changed(self, model: str) -> None:
        owner = SessionId(self.segments[0])
        policy = dict(self.store.bindings.receipt(owner).policy)
        self.store.runtime.commit_refreshed_policy(
            self.edit.epoch, session_id=owner, old=policy, new={**policy, "model": model},
            generation=self.store.sessions.get(owner).runtime_generation)

    @rule(unpins=st.booleans())
    def settle(self, unpins: bool) -> None:
        flags = {"pinned": False} if unpins else {}
        if not self.settled and (self.archived or (self.pinned and not unpins)):
            with pytest.raises(AuthorityRefusal, match="^session_(archived|pinned)$"):
                self.edit(self.tip, settled=True, **flags)
            return
        self._moved(True, self.edit(self.tip, settled=True, **flags), not self.settled)
        self.pinned = self.pinned and not unpins

    @rule()
    def reopen(self) -> None:
        self._moved(False, self.edit(self.tip, settled=False), self.settled)

    @precondition(lambda self: self.receipts)
    @rule(data=st.data(), pins=st.booleans())
    def undo(self, data: st.DataObject, pins: bool) -> None:
        number, settled = data.draw(st.sampled_from(self.receipts))
        before = self.store.sessions.get(SessionId(self.tip))
        takes = number == self.stands and settled is self.settled and not self.archived
        if takes and not settled and self.pinned:
            with pytest.raises(AuthorityRefusal, match="^session_pinned$"):
                self.edit(self.tip, settled=True, settle_revision=number)
            return
        flags = {"pinned": True} if pins and settled else {}
        self._moved(not settled, self.edit(self.tip, settled=not settled, settle_revision=number, **flags), takes)
        if takes:
            self.pinned = self.pinned or bool(flags)
        else:
            assert self.store.sessions.get(SessionId(self.tip)) == before

    @rule(pinned=st.booleans())
    def pin(self, pinned: bool) -> None:
        self.edit(self.tip, pinned=pinned)
        if pinned and self.settled:
            self.settled, self.stands = False, None
        self.pinned = pinned

    @rule(archived=st.booleans())
    def archive(self, archived: bool) -> None:
        self.edit(self.tip, archived=archived)
        self.archived = archived

    @rule()
    def read(self) -> None:
        self.edit(self.tip, unread=False)

    @precondition(lambda self: not self.archived)
    @rule(rotates=st.booleans(), settles=st.booleans())
    def compress(self, rotates: bool, settles: bool) -> None:
        if rotates:
            owner, child = SessionId(self.segments[0]), f"chat-{len(self.segments)}"
            _publish(self.store, self.tip, child)
            if self.binding:
                self.store.bindings.adopt_untracked_compression(
                    epoch=self.edit.epoch, session_id=owner, expected=self.store.bindings.receipt(owner))
            self.segments.append(child)
        else:
            self.store.messages.compact(SessionId(self.tip), _shortened(self.store, self.tip))
        if settles:
            self.act_as_seen(back=1, settled=True)

    @precondition(lambda self: self.binding and not self.archived)
    @rule()
    def start_over(self) -> None:
        """The lists show a chat again once something is said in it after its reset."""
        child = f"chat-{len(self.segments)}"
        _reset(self.store, self.edit.epoch, self.tip, child, self.binding)
        self.segments.append(child)
        self.resets += 1
        self.pinned, self.project = self.store.sessions.get(SessionId(child)).pinned, None
        self.speak()

    @precondition(lambda self: not self.archived and not self.resets)
    @rule(data=st.data(), settles=st.booleans())
    def restore(self, data: st.DataObject, settles: bool) -> None:
        """Its export, imported in another store with its segments in any order. After a reset it would be two chats there."""
        if len(self.segments) == 1:
            self.compress(rotates=True, settles=False)
        exports = self.store.maintenance.export_session_lineage(SessionId(self.tip), include_inactive=True).segments
        self.teardown()
        self._open_a_store()
        _restore(self.store, [exports[place] for place in data.draw(st.permutations(range(len(exports))))])
        self.binding, self.looks = None, []
        # A copy says what the chat is, and no longer what may be taken back of it. The projects are the other store's.
        self.stands = self.stands if self.settled else None
        self.project = "" if self.project == "" else None
        self.look()
        if settles:
            self.act_as_seen(back=1, settled=True)

    @invariant()
    def the_chat_is_where_it_was_last_put(self) -> None:
        shelf = {self.tip} if self.settled and not self.archived else set()
        opened = {self.tip} if not self.settled and not self.archived else set()
        assert (_shelf(self.store), _open(self.store)) == (shelf, opened)

    @invariant()
    def no_message_is_lost(self) -> None:
        everything = TranscriptRead(view=TranscriptView.ALL)
        kept = {row.content for sid in self.segments for row in self.store.messages.read_transcript(SessionId(sid), everything)}
        assert {f"message {n}" for n in range(1, self.said + 1)} <= kept


def test_no_order_of_events_settles_or_reopens_a_chat_nobody_asked_to(backend_factory, scope_a, monkeypatch):
    machine = type("BoundSettleMachine", (SettleMachine,), {
        "backend_factory": staticmethod(backend_factory), "patch": monkeypatch, "scope": scope_a})
    run_state_machine_as_test(machine, settings=settings(max_examples=15, stateful_step_count=30))
