"""A message ends the settle mark of its chat in its own write, and nearly every message is to a chat that has none."""

import pytest

from persistence.sqlite.conversation._store.messages import append_message
from persistence.sqlite.conversation._store.sessions import create_session


@pytest.fixture
def db(backend, scope_a):
    return backend.open(scope_a).holder()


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
