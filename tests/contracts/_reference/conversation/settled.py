"""Settled chats: the rule and the marks of ``persistence/sqlite/conversation/_store/settled.py``.

Every function takes the store handle and the scope; a chat is every row of its compression lineage and, for a local one, of its receipt lineage."""

from __future__ import annotations

import functools
from typing import Any, Callable, Iterable, Optional, TypeVar

from persistence import ProfileScope
from session_rules.turns import TODO_INJECTION_HEADER

from .._authority import authority_state
from .transcript_store import transcripts_of

_T = TypeVar("_T")


def chat_rows(backend: Any, scope: ProfileScope, session_id: str) -> list[dict[str, Any]]:
    from ..authority.bindings_lineage import local_conversation_ids

    table = backend.sessions._table(scope)
    meta = authority_state(backend, scope).snapshot["meta"]
    ids = dict.fromkeys([*backend.sessions._lineage_ids(table, str(session_id)), *local_conversation_ids(meta, table, str(session_id))])
    return [table[sid] for sid in ids if sid in table]


def listed_row(backend: Any, scope: ProfileScope, session_id: str) -> dict[str, Any]:
    """The row that stands for the chat in the lists: the first of its compression lineage."""
    table = backend.sessions._table(scope)
    ids = backend.sessions._lineage_ids(table, str(session_id))
    return next(table[sid] for sid in ids if table[sid]["parent_session_id"] not in ids)


def last_active(backend: Any, scope: ProfileScope, row: dict[str, Any]) -> float:
    return backend.sessions._effective_last_active(scope, backend.sessions._table(scope), row) or 0.0


def is_settled(backend: Any, scope: ProfileScope, row: dict[str, Any]) -> bool:
    """Whether the chat of a listed row is settled: the one rule, for the lists, their counts and the writes."""
    return row["settled_at"] is not None and not row["pinned"] and last_active(backend, scope, row) <= row["settled_at"]


def said_since(backend: Any, scope: ProfileScope, rows: Iterable[dict[str, Any]], message_id: Optional[int]) -> bool:
    """Whether anything was said in the chat of these rows after the message with this id; never with none named, and not in the segments before that message's own."""
    if message_id is None:
        return False
    parents, transcripts = {row["session_id"]: row["parent_session_id"] for row in rows}, transcripts_of(backend, scope)
    said = {sid: transcripts[sid].rows for sid in parents if sid in transcripts}
    known = {message.message.message_uid for stored in said.values() for message in stored if message.id <= message_id}
    segment = next((sid for sid, stored in said.items() if any(message.id == message_id for message in stored)), None)
    while (segment := parents.get(segment)) is not None:
        said.pop(segment, None)
    return any(message.id > message_id and message.message.message_uid not in known and not _of_a_compaction(message.message)
               and message.message.display_kind != "model_switch" for stored in said.values() for message in stored)


def _of_a_compaction(message: Any) -> bool:
    """Its summary, or the task list it carries on."""
    return message.compressed_summary or (message.role == "user" and str(message.content).startswith(f"{TODO_INJECTION_HEADER}\n"))


def set_mark(rows: Iterable[dict[str, Any]], settled_at: Optional[float], revision: int) -> None:
    for row in rows:
        row.update(settled_at=settled_at, settle_revision=revision)


def next_revision(rows: Iterable[dict[str, Any]]) -> int:
    """The number of the next settle, reopen or reset of the chat of these rows: none of them had it yet."""
    return 1 + max(abs(row["settle_revision"]) for row in rows)


def carry_mark(table: dict[str, dict[str, Any]], session_id: str, children: Iterable[str]) -> None:
    """Leave the compressed segments that a writer without marks added after this one as the rest of their chat."""
    set_mark([table[child] for child in children], table[session_id]["settled_at"], table[session_id]["settle_revision"])


def pin_ends_mark(rows: Iterable[dict[str, Any]]) -> None:
    for row in rows:
        if row["settled_at"] is not None:
            set_mark([row], None, -abs(row["settle_revision"]))


def bring_back(backend: Any, scope: ProfileScope, session_id: str, staged: Optional[dict[str, dict[str, Any]]] = None) -> None:
    """The chat is used: it is open, and its last settle or reopen is not one to take back any more. ``staged``: the sessions table of the transaction this is part of."""
    row = backend.sessions._table(scope).get(str(session_id))
    if row is not None and (row["settled_at"] is not None or row["settle_revision"] > 0):
        rows = chat_rows(backend, scope, session_id)
        set_mark(rows if staged is None else [staged[row["session_id"]] for row in rows], None, -abs(row["settle_revision"]))


def says_nothing(compaction: Callable[..., _T]) -> Callable[..., _T]:
    """A compaction verb of a repository: a chat that is settled stays so, though the rows it writes can be of now."""
    @functools.wraps(compaction)
    def run(self: Any, session_id: str, *args: Any, **kwargs: Any) -> _T:
        backend, scope = self._backend, self._backend.scope
        row = backend.sessions._table(scope).get(str(session_id))
        settled = row is not None and row["settled_at"] is not None and is_settled(backend, scope, listed_row(backend, scope, session_id))
        result = compaction(self, session_id, *args, **kwargs)
        listed = listed_row(backend, scope, session_id) if settled else None
        if listed is not None and listed["settled_at"] is not None:
            at = max(listed["settled_at"], last_active(backend, scope, listed))
            set_mark(chat_rows(backend, scope, session_id), at, listed["settle_revision"])
        return result
    return run


def align_mark(backend: Any, scope: ProfileScope, session_id: str) -> None:
    """Leave a chat that an import brought, or added a segment to, as its listed row has it, under the last number of its segments."""
    listed, rows = listed_row(backend, scope, session_id), list(chat_rows(backend, scope, session_id))
    settled, last = is_settled(backend, scope, listed), next_revision(rows) - 1
    set_mark(rows, listed["settled_at"] if settled else None, last if settled else -last)
