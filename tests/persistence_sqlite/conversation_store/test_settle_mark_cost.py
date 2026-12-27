"""A message ends the settle mark of its chat in its own write, and nearly every message is to a chat that has none. A
settle asks under the write lock what was said since its caller looked, and a compaction can have written a lot since."""

import pytest

from persistence import SessionId
from persistence.authority.runtime import Sidebar
from persistence.conversation.messages import ConversationRequest, NewMessage
from persistence.sqlite.conversation._store.messages import append_message, append_messages_batch
from persistence.sqlite.conversation._store.sessions import create_session
from persistence.sqlite.conversation._store.uid_projection import UID_INDEX


@pytest.fixture
def store(backend, scope_a):
    return backend.open(scope_a)


@pytest.fixture
def db(store):
    return store.holder()


def _statements_of_an_append(db, sid):
    statements = []
    db._conn.set_trace_callback(statements.append)
    try:
        append_message(db, sid, role="user", content="one more thing")
    finally:
        db._conn.set_trace_callback(None)
    return len(statements)


def test_only_the_message_that_brings_a_chat_back_pays_for_that(db):
    for sid in ("open", "settled"):
        create_session(db, sid, source="desktop")
        append_message(db, sid, role="user", content="hello")
    db._conn.execute("UPDATE sessions SET settled_at = 1.0, settle_revision = 1 WHERE id = 'settled'")
    db._conn.commit()

    unmarked = _statements_of_an_append(db, "open")
    assert _statements_of_an_append(db, "settled") > unmarked
    assert _statements_of_an_append(db, "settled") == unmarked


def _work_of_a_settle(store, db, sid, seen):
    work = []
    epoch = store.runtime.begin_epoch(instance_id=sid)
    db._conn.set_progress_handler(lambda: work.append(1) and None, 100)
    try:
        settled = store.runtime.mutate(epoch, principal_id="p", session_id=sid, request_id=sid, expected_revision=0,
                                       command=Sidebar(settled=True, seen_message_id=seen), owner=None).result
    finally:
        db._conn.set_progress_handler(None, 0)
    assert settled["settled_changed"] is True
    return len(work)


@pytest.mark.parametrize("indexed", [True, False], ids=["uids indexed", "before that index is built"])
def test_a_settle_after_a_compaction_reads_what_was_kept_once(store, db, indexed):
    if not indexed:
        db._conn.execute(f"DROP INDEX {UID_INDEX}")
    work = {}
    for kept in (100, 1000):
        sid = f"kept-{kept}"
        create_session(db, sid, source="desktop")
        append_messages_batch(db, sid, [{"role": role, "content": "hello"} for _ in range(kept // 2) for role in ("user", "assistant")])
        seen = store.sessions.summary(SessionId(sid)).last_message_id
        rows = store.messages.read_conversation(SessionId(sid), ConversationRequest(include_row_ids=True))
        store.messages.compact(SessionId(sid), [NewMessage(role="user", content="summary", compressed_summary=True),
                                                *(NewMessage.from_live(row.as_openai_message()) for row in rows)])
        work[kept] = _work_of_a_settle(store, db, sid, seen)

    # Ten times as many messages are ten times the work, and not a hundred times.
    assert work[1000] < 20 * work[100]
