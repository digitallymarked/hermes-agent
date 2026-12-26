"""The raw ``state.db`` schema catch-up on the SQLite backend: one declared order (columns, the canonical DDL, columns again) brings an old store up to date, an index on a missing column included."""

import sqlite3
from contextlib import closing

import pytest

from persistence import SessionId
from persistence.authority import runtime as rt
from persistence.conversation.messages import NewMessage
from persistence.conversation.sessions import SessionCountQuery, SessionOrder, SessionQuery, SessionWindow
from persistence.sqlite._schema import reconcile_state_schema
from persistence_assembly import open_persistence, open_persistence_reader, profile_scope
from tests.fixtures.storage_holder import omit_session_list_revision
from tests.fixtures.storage_seed import seed_messages, seed_session


def _lagging_store_with_history(home, rows=5, columns=("last_read_at",), settled=False):
    """A real store with some history, some ``sessions`` columns (by default the indexed ``last_read_at``) dropped."""
    home.mkdir(parents=True, exist_ok=True)
    path = home / "state.db"
    with open_persistence(profile_scope(home=home)) as store:
        seed_session(store, "kept", "cli")
        seed_messages(store, "kept", *({"role": "user", "content": f"history {i} " * 40} for i in range(rows)))
        if settled:
            _edit(store, settled=True)
    with closing(sqlite3.connect(path)) as conn:
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        for index in ("idx_sessions_effective_activity", "idx_sessions_local_created_started"):
            conn.execute(f"DROP INDEX IF EXISTS {index}")
        omit_session_list_revision(conn)
        for column in columns:
            conn.execute(f"ALTER TABLE sessions DROP COLUMN {column}")
        conn.commit()
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    return path


#: What settling adds to ``sessions``: a store from before it has neither, one of a build before the release only the first.
SETTLE_COLUMNS = ("settled_at", "settle_revision")


def _edit(store, **flags):
    """A sidebar edit of the one chat; its receipt."""
    kept = store.sessions.get(SessionId("kept"))
    return store.runtime.mutate(
        store.runtime.begin_epoch(instance_id="upgrade"), principal_id="p", session_id="kept", owner=None,
        request_id=f"edit-{kept.runtime_revision}", expected_revision=kept.runtime_revision, command=rt.Sidebar(**flags)).result


def _listed(store, settled):
    entries = store.sessions.list_sessions(SessionQuery(order=SessionOrder.LAST_ACTIVE, settled=settled), compact_rows=True)
    assert store.sessions.count_sessions(SessionCountQuery(settled=settled)) == len(entries)
    return [str(entry.session.session_id) for entry in entries]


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
    """The owner's open adds the settle columns to a store written before them and keeps every row; a settle
    then moves the session-list revision, so the triggers rebuilt over the new column journal it."""
    home = tmp_path / "profiles" / "scribe"
    path = _lagging_store_with_history(home, columns=SETTLE_COLUMNS)
    assert not _session_columns(path) & set(SETTLE_COLUMNS)

    with open_persistence(profile_scope(home=home)) as store:
        kept = store.sessions.get(SessionId("kept"))
        assert (kept.message_count, kept.settled_at, kept.settle_revision) == (5, None, 0)
        assert len(store.messages.read_transcript("kept")) == 5
        before = store.maintenance.session_change_window(max_rows=10, max_outside=10).revision
        _edit(store, settled=True)

        assert store.sessions.get(SessionId("kept")).settled_at is not None
        assert store.maintenance.session_change_window(max_rows=10, max_outside=10).revision > before
    assert _session_columns(path) >= set(SETTLE_COLUMNS)


def test_a_chat_settled_before_settles_had_numbers_is_in_settled_and_is_reopened_and_undone(tmp_path):
    home = tmp_path / "profiles" / "scribe"
    _lagging_store_with_history(home, columns=("settle_revision",), settled=True)

    with open_persistence_reader(home) as store:
        assert _listed(store, "only") == ["kept"]
        assert store.maintenance.export_session(SessionId("kept")).session.settled_at is not None

    with open_persistence(profile_scope(home=home)) as store:
        assert _listed(store, "only") == ["kept"]
        assert len(store.messages.read_transcript("kept")) == 5
        # Its row shows the number of a chat that has none yet.
        shown = store.sessions.get(SessionId("kept")).settle_revision
        reopened = _edit(store, settled=False, settle_revision=shown)
        assert (reopened["settled_changed"], _listed(store, "exclude")) == (True, ["kept"])
        assert _edit(store, settled=True, settle_revision=reopened["settle_revision"])["settled_changed"] is True

        store.messages.append(SessionId("kept"), NewMessage(role="user", content="one more thing"))
        assert (_listed(store, "exclude"), _listed(store, "only")) == (["kept"], [])


@pytest.mark.parametrize("columns", [SETTLE_COLUMNS, (*SETTLE_COLUMNS, "created_source")])
def test_a_reader_lists_and_exports_a_store_no_writer_has_caught_up_yet(tmp_path, columns):
    """A backup or a listing may be the first to meet a store after an update. A reader adds no column, so one the
    store lacks reads as unset, and the store stays as it is until its owner opens it."""
    home = tmp_path / "profiles" / "scribe"
    path = _lagging_store_with_history(home, columns=columns)
    before = path.read_bytes()

    with open_persistence_reader(home) as store:
        [listed] = store.sessions.list_sessions(SessionQuery(), SessionWindow(limit=10), compact_rows=True)
        assert (listed.session.session_id, listed.session.settled_at, listed.session.settle_revision) == ("kept", None, 0)
        assert store.sessions.summary(SessionId("kept"), compact_rows=True).session.message_count == 5

        single = store.maintenance.export_session(SessionId("kept"))
        whole = store.maintenance.export_session_lineage(SessionId("kept"))
        for exported in (single, *store.maintenance.export_all(), *whole.segments):
            assert (exported.session.id, exported.session.settled_at, len(exported.messages)) == ("kept", None, 5)

        # Nothing in it is settled, so each settled view says so.
        assert [_listed(store, settled) for settled in ("include", "exclude", "only")] == [["kept"], ["kept"], []]

    assert path.read_bytes() == before
    assert not _session_columns(path) & set(SETTLE_COLUMNS)
