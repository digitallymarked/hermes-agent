"""Settled chats: which ones are, for the lists and the writes alike, and how a chat gets its mark, hands it on and loses
it to new activity. What a settle or a reopen asks for is ``persistence.sqlite.authority._mutation``'s.

``settled_at`` is the time that is shown and sorted by. ``settle_revision`` counts the chat's settles, reopens and resets,
so that an edit can name the one it takes back whatever the clocks say; it is negative once the chat was used after the
last of them, as a reset does. Every row of a chat has the same two, but for the segments before a reset."""


from __future__ import annotations

import functools
import json
from typing import Any, Callable, Iterable, Optional, TypeVar

from persistence.sqlite._holder import StoreHolder
from persistence.sqlite._schema_ddl import _non_continuation_child_sql
from persistence.sqlite.conversation._store.local import owned_lineage_ids
from persistence.sqlite.conversation._store.portability import missing_session_columns
from persistence.sqlite.conversation._store.rules import EPOCH_MIN
from persistence.sqlite.conversation._store.sql_common import _CHAIN_MAX_SQL, _sql_in_window, _sql_session_last_active
from persistence.sqlite.conversation._store.uid_projection import UID_INDEX, has_uid_index
from session_rules.turns import TODO_INJECTION_HEADER

_T = TypeVar("_T")


#: The newest activity of the chat a listed row ``s`` stands for; ``cm`` is its ``chain_max`` (``_CHAIN_MAX_SQL``).
EFFECTIVE_LAST_ACTIVE_SQL = (
    f"COALESCE(cm.effective_last_active, {_sql_session_last_active('s')}, {_sql_in_window('s.started_at')})")

#: What a write of new activity ends its update of the row in, for ``bring_back`` to know whether there is a mark to end.
RETURNING_MARK_SQL = " RETURNING settled_at, settle_revision"

#: What a pin sets beside itself: it takes the mark off, and that settle is not one to take back any more.
PIN_ENDS_MARK_SQL = (", settled_at = NULL, settle_revision = "
                     "CASE WHEN settled_at IS NULL THEN settle_revision ELSE -ABS(settle_revision) END")


def settled_at_sql(holder: StoreHolder) -> str:
    """The settle mark of a listed row ``s``, as far as *holder*'s store can carry one."""
    return "NULL" if missing_session_columns(holder, ("settled_at",)) else "s.settled_at"


def is_settled_sql(settled_at: str = "s.settled_at") -> str:
    """Whether the chat of a listed row ``s`` is settled: the one rule, for the lists, their counts and the writes.

    New activity and a pin take the mark off in the write that brings them. The pin and the times are asked all the same,
    for a writer that knows nothing of marks: an earlier version on the same file. SQLite stops at the first false term,
    so only a row with a mark pays for its activity. A chat with no trusted time ranks at the window's floor: nothing
    says that it was used since."""
    return (f"({settled_at} IS NOT NULL AND s.pinned = 0"
            f" AND COALESCE({EFFECTIVE_LAST_ACTIVE_SQL}, {EPOCH_MIN!r}) <= {settled_at})")


def chat_ids(conn, session_id: str) -> list[str]:
    """Every row of a chat: its compression lineage and, of a local one, each segment that its resets left behind; its
    creation id is one of them, and stays the target of its turns."""
    from persistence.sqlite.conversation._store.sessions import _LINEAGE_CTE_SQL
    lineage = conn.execute(_LINEAGE_CTE_SQL + "SELECT id FROM lineage", (session_id, session_id)).fetchall()
    return list(dict.fromkeys([*(row[0] for row in lineage), *owned_lineage_ids(conn, session_id)]))


def listed_chat(conn, session_id: str):
    """How the lists have the chat of this row, whichever segment of its compression lineage that is: its mark, pin,
    archive and project, its newest activity, and whether it is ``settled``."""
    from persistence.sqlite.conversation._store.sessions import _LINEAGE_CTE_SQL
    return conn.execute(_LINEAGE_CTE_SQL + f""",
              root(id) AS (
                SELECT id FROM sessions WHERE id IN (SELECT id FROM lineage)
                AND COALESCE(parent_session_id, '') NOT IN (SELECT id FROM lineage)
              ),
              chain(root_id, cur_id) AS (
                SELECT id, id FROM root
                UNION ALL{_CHAIN_MAX_SQL}
            SELECT s.settled_at, s.settle_revision, s.pinned, s.archived, s.project_id,
                {EFFECTIVE_LAST_ACTIVE_SQL} AS last_active, {is_settled_sql()} AS settled
            FROM root JOIN sessions s ON s.id = root.id LEFT JOIN chain_max cm ON cm.root_id = s.id
            """, (session_id, session_id)).fetchone()


def said_since(conn, ids: Iterable[str], message_id: Optional[int]) -> bool:
    """Whether anything was said in the chat of these rows after the message with this id; never with none named. The
    segments before that message's own are not asked: an import can give them the higher ids. What a compaction writes is
    not said: its summary, the task list it carries on, and the messages it keeps, which are there twice from then on,
    and not always in the order they were said. Nor is the note that tells the model of a change of model."""
    from_index = f"INDEXED BY {UID_INDEX}" if has_uid_index(conn) else ""  # and not from the messages, bodies and all
    return bool(conn.execute(f"""
        WITH RECURSIVE chat(id) AS (SELECT value FROM json_each(:ids)),
        before(id) AS (
            SELECT s.parent_session_id FROM messages m JOIN sessions s ON s.id = m.session_id WHERE m.id = :seen
            UNION SELECT s.parent_session_id FROM before JOIN sessions s ON s.id = before.id)
        SELECT EXISTS (
            SELECT 1 FROM messages m WHERE m.session_id IN (SELECT id FROM chat EXCEPT SELECT id FROM before) AND m.id > :seen
            AND m._compressed_summary = 0 AND COALESCE(m.display_kind, '') != 'model_switch'
            AND NOT (m.role = 'user' AND COALESCE(m.content, '') LIKE :tasks)
            AND COALESCE(m.message_uid, '') NOT IN (
                SELECT message_uid FROM messages {from_index}
                WHERE session_id IN (SELECT id FROM chat) AND id <= :seen AND message_uid IS NOT NULL))
        """, {"ids": json.dumps(list(ids)), "seen": message_id, "tasks": f"{TODO_INJECTION_HEADER}\n%"}).fetchone()[0])


def set_mark(conn, ids: Iterable[str], settled_at: Optional[float], revision: int) -> None:
    conn.execute("UPDATE sessions SET settled_at = ?, settle_revision = ? WHERE id IN (SELECT value FROM json_each(?))",
                 (settled_at, revision, json.dumps(list(ids))))


def next_revision(conn, ids: Iterable[str]) -> int:
    """The number of the next settle, reopen or reset of the chat of these rows: none of them had it yet."""
    return 1 + conn.execute("SELECT MAX(ABS(settle_revision)) FROM sessions WHERE id IN (SELECT value FROM json_each(?))",
                            (json.dumps(list(ids)),)).fetchone()[0]


def carry_mark(conn, session_id: str, children: Iterable[str]) -> None:
    """Leave the compressed segments that a writer without marks added after this one as the rest of their chat."""
    marked = conn.execute("SELECT settled_at, settle_revision FROM sessions WHERE id = ?", (session_id,)).fetchone()
    set_mark(conn, children, marked["settled_at"], marked["settle_revision"])


def bring_back(conn, session_id: str, marked) -> None:
    """The chat is used, so it is open, and its last settle or reopen is not one to take back any more. *marked*: its row,
    as the caller's own statement had it, so that a chat without a mark costs nothing here."""
    if marked is not None and (marked["settled_at"] is not None or marked["settle_revision"] > 0):
        set_mark(conn, chat_ids(conn, session_id), None, -abs(marked["settle_revision"]))


def says_nothing(compaction: Callable[..., _T]) -> Callable[..., _T]:
    """A compaction says nothing in its chat: one that is settled stays so, though the rows it writes can be of now. The
    copy a reset or a branch gets is published the same way, and a reset has ended the mark by then."""
    @functools.wraps(compaction)
    def run(holder, conn, *args, **kwargs):
        session_id = kwargs["parent_session_id"] if "parent_session_id" in kwargs else args[0]
        marked = conn.execute("SELECT settled_at FROM sessions WHERE id = ?", (session_id,)).fetchone()
        settled = marked is not None and marked[0] is not None and listed_chat(conn, session_id)["settled"]
        result = compaction(holder, conn, *args, **kwargs)
        chat = listed_chat(conn, session_id) if settled else None
        if chat is not None and chat["settled_at"] is not None:
            set_mark(conn, chat_ids(conn, session_id), max(chat["settled_at"], chat["last_active"] or 0.0), chat["settle_revision"])
        return result
    return run


def align_mark(conn, session_id: str) -> None:
    """Leave a chat that an import brought, or added a segment to, as its listed row has it: what is restored over a chat
    neither settles nor reopens it, unless it is newer than the settle. Its number is the last that any segment has, which
    can be of one after a reset."""
    chat, ids = listed_chat(conn, session_id), chat_ids(conn, session_id)
    last = next_revision(conn, ids) - 1
    set_mark(conn, ids, chat["settled_at"] if chat["settled"] else None, last if chat["settled"] else -last)


def drop_ended_marks(holder: StoreHolder, rows: Iterable[dict[str, Any]]) -> None:
    """Take a mark that has ended off the *rows* that leave the store, so that ``settled_at`` alone says whether a chat is
    settled, in a list as in an export. The segments before a row are asked for their activity as those after it are: the
    lists have the chat by its first one."""
    marked = [row for row in rows if row.get("settled_at") is not None]
    if not marked:
        return
    ids = json.dumps([row["id"] for row in marked])
    settled = {row[0] for row in holder._read_all(
        "WITH RECURSIVE before(root_id, cur_id) AS (SELECT value, value FROM json_each(?) UNION"
        " SELECT b.root_id, parent.id FROM before b JOIN sessions child ON child.id = b.cur_id"
        " JOIN sessions parent ON parent.id = child.parent_session_id"
        f" WHERE parent.end_reason = 'compression' {_non_continuation_child_sql('child.', 'parent.id')}),"
        f" chain(root_id, cur_id) AS (SELECT root_id, cur_id FROM before UNION{_CHAIN_MAX_SQL}"
        " SELECT s.id FROM sessions s LEFT JOIN chain_max cm ON cm.root_id = s.id"
        f" WHERE s.id IN (SELECT value FROM json_each(?)) AND {is_settled_sql()}", (ids, ids))}
    for row in marked:
        if row["id"] not in settled:
            row["settled_at"] = None
