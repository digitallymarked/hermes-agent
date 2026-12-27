"""``live_listing_facts`` is one read of the store: a turn that settles while it reads is running in all it says, or over in
all of it. In between, a chat would read as idle with the outcome of the turn before its last one. Every open window polls
it, so what it reads of a chat does not grow with the chat."""

from persistence import SessionId
from persistence.conversation.sessions import NewSession


def _admit(store, epoch, sid, request_id, intent="queue"):
    store.admissions.admit(epoch=epoch, principal_id="p", session_id=sid, request_id=request_id,
                           payload={"text": request_id}, intent=intent)


def test_a_turn_that_settles_during_the_read_is_still_running_in_all_of_it(backend, scope_a):
    store, sid = backend.open(scope_a), SessionId("live-1")
    store.sessions.create(NewSession("live-1", "cli"))
    epoch = store.runtime.begin_epoch(instance_id="owner")
    _admit(store, epoch, sid, "r1")
    claimed = store.admissions.claim(epoch=epoch, session_id=sid)
    settled = []

    def settle_once(sql):
        if not settled and "FROM session_admissions" in sql:
            settled.append(store.admissions.settle(
                epoch=epoch, admission_id=claimed.admission_id, generation=claimed.generation, outcome="completed"))

    before = store.sessions.get(sid)
    with store.holder()._read_ctx() as reader:
        reader.set_trace_callback(settle_once)
        try:
            facts = store.sessions.live_listing_facts([sid])
        finally:
            reader.set_trace_callback(None)
    row = facts.rows[sid]
    assert settled and store.sessions.get(sid).runtime_revision > before.runtime_revision
    assert [ref.status for ref in facts.pending.get(sid, ())] == ["started"]
    assert (row.runtime_revision, row.last_turn, row.last_turn_outcome) == (before.runtime_revision, None, None)


def _vm_steps(store, sid):
    """SQLite VM instructions that one poll of the chat spends."""
    steps = []
    with store.holder()._read_ctx() as reader:
        reader.set_progress_handler(lambda: steps.append(1) or 0, 1)
        try:
            assert store.sessions.live_listing_facts([sid]).rows[sid].last_turn_outcome == "completed"
        finally:
            reader.set_progress_handler(None, 0)
    return len(steps)


def test_a_poll_costs_no_more_once_a_chat_has_run_many_turns(backend, scope_a):
    store, sid = backend.open(scope_a), SessionId("live-1")
    store.sessions.create(NewSession("live-1", "cli"))
    epoch = store.runtime.begin_epoch(instance_id="owner")
    cost = []
    for turns in (3, 60):
        for n in range(turns):
            _admit(store, epoch, sid, f"{turns}-{n}", "redirect" if n == turns - 1 else "queue")
            claimed = store.admissions.claim(epoch=epoch, session_id=sid)
            store.admissions.settle(epoch=epoch, admission_id=claimed.admission_id, generation=claimed.generation, outcome="completed")
        cost.append(_vm_steps(store, sid))
    assert cost[1] <= cost[0], cost
