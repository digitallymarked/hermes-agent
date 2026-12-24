"""The raw ``state.db`` schema catch-up on the SQLite backend: one declared order (columns, the canonical DDL, columns again) brings an old store up to date, an index on a missing column included."""

import sqlite3
from contextlib import closing

from persistence import SessionId
from persistence.authority import runtime as rt
from persistence.sqlite._schema import reconcile_state_schema
from persistence_assembly import open_persistence, profile_scope
from tests.fixtures.storage_holder import omit_session_list_revision
from tests.fixtures.storage_seed import seed_messages, seed_session


def _lagging_store_with_history(home, rows=5, column="last_read_at"):
    """A real store with some history, one ``sessions`` column (by default the indexed ``last_read_at``) dropped."""
    home.mkdir(parents=True, exist_ok=True)
    path = home / "state.db"
    with open_persistence(profile_scope(home=home)) as store:
        seed_session(store, "kept", "cli")
        seed_messages(store, "kept", *({"role": "user", "content": f"history {i} " * 40} for i in range(rows)))
    with closing(sqlite3.connect(path)) as conn:
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        conn.execute("DROP INDEX IF EXISTS idx_sessions_effective_activity")
        omit_session_list_revision(conn)
        conn.execute(f"ALTER TABLE sessions DROP COLUMN {column}")
        conn.commit()
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    return path


def _session_columns(path):
    with closing(sqlite3.connect(path)) as conn:
        return {row[1] for row in conn.execute("PRAGMA table_info(sessions)")}


def test_every_raw_schema_catch_up_handles_an_old_indexed_column(tmp_path):
    """Every raw caller catches an old store (indexed column missing) up through ``apply_declared_schema``, the one
    owner of the columns, SCHEMA_SQL, columns order."""
    path = _lagging_store_with_history(tmp_path / "profiles" / "scribe")
    with closing(sqlite3.connect(path)) as conn:
        reconcile_state_schema(conn, path.parent)
        assert not conn.in_transaction
    assert "last_read_at" in _session_columns(path)


def test_a_store_from_before_settling_opens_with_its_history_and_settles_a_chat(tmp_path):
    """The owner's open adds ``sessions.settled_at`` to a store written before it and keeps every row; a settle
    then moves the session-list revision, so the triggers rebuilt over the new column journal it."""
    home = tmp_path / "profiles" / "scribe"
    path = _lagging_store_with_history(home, column="settled_at")
    assert "settled_at" not in _session_columns(path)

    with open_persistence(profile_scope(home=home)) as store:
        kept = store.sessions.get(SessionId("kept"))
        assert (kept.message_count, kept.settled_at) == (5, None)
        assert len(store.messages.read_transcript("kept")) == 5
        before = store.maintenance.session_change_window(max_rows=10, max_outside=10).revision
        epoch = store.runtime.begin_epoch(instance_id="upgrade")
        store.runtime.mutate(epoch, principal_id="p", session_id="kept", request_id="settle", owner=None,
                             expected_revision=kept.runtime_revision, command=rt.Sidebar(settled=True))

        assert store.sessions.get(SessionId("kept")).settled_at is not None
        assert store.maintenance.session_change_window(max_rows=10, max_outside=10).revision > before
    assert "settled_at" in _session_columns(path)
