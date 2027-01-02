"""Background processes by the chat they belong to, for ``subagent.roster`` and the ``process.*`` verbs that need no open
chat (``methods_subagents``).

A process belongs to the conversation whose stored id it was spawned under. One spawned by a subagent belongs to the
chat that delegated: the parent links of the delegate rows lead there. One a separate ``hermes chat -q`` run started
belongs to the chat whose turn launched that run, also across profiles, by the link the gateway signed and recorded
(``agent.turn_launch``): that chat's profile then sees that process and nothing else of the other. Anything else is not
guessed: a process whose conversation is gone is listed without one, for the profile that started it, and any other
process of another profile is never named. Only processes this host tracks are known here; the machine is not searched.
"""

from __future__ import annotations

import logging
import sys
import threading
import time
from collections.abc import Callable, Iterable, Mapping
from contextlib import AbstractContextManager
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Optional

from terminal_backends.process_kind import (
    JOB, SERVICE, UNKNOWN, cut_short, job_failed, stopped_on_purpose)

logger = logging.getLogger(__name__)

# After its exit notice was handed over, how long a chat counts as working before its turn has begun.
FOLLOW_UP_START_S = 20.0
# Runs nobody can settle: no client lists them among the chats, so none of them keeps a project open.
_NO_CHAT_SOURCES = ("cron", "kanban", "oneshot", "subagent", "tool")
_MEMORY_TTL_S = 5.0


@dataclass(frozen=True, slots=True)
class Chat:
    """The conversation a process belongs to, across its compressions."""

    session_id: str
    segments: frozenset[str]
    title: str
    project_id: str
    #: The process was started by a subagent of this chat.
    delegated: bool
    last_active: float
    turn_started_at: Optional[float]
    #: The process was started by a separate ``hermes chat -q`` run a turn of this chat launched: that run's profile.
    helper: str = ""


@dataclass(frozen=True, slots=True)
class Mark:
    """A chat its user has settled, and how far it had come then."""

    profile: str
    ids: frozenset[str]
    last_active: float
    message_count: int
    #: The client looks past the pin that the store still has.
    unpinned: bool = False


@dataclass(frozen=True, slots=True)
class Stores:
    """The profiles of this host, as the RPC layer resolves them (``None``: the launch profile)."""

    open: Callable[[Optional[str]], AbstractContextManager]
    home: Callable[[Optional[str]], Path]
    namespaces: Callable[[Optional[str]], set]
    stored_owner: Callable[[Any, tuple, set], str]


class ChatLookup:
    """Which chat of one profile's store a process belongs to."""

    def __init__(self, stores: Stores, profile: Optional[str], db: Any) -> None:
        self.db, self._stored_owner = db, stores.stored_owner
        self._namespaces, self._home = stores.namespaces(profile), Path(stores.home(profile))
        self._stores = stores
        self._chats: dict[str, Optional[Chat]] = {}
        self._elsewhere: dict[tuple[str, str], bool] = {}

    def chat(self, session_id: str) -> Optional[Chat]:
        if session_id not in self._chats:
            self._chats[session_id] = self._read(session_id)
        return self._chats[session_id]

    def _read(self, session_id: str) -> Optional[Chat]:
        from persistence.conversation.sessions import SessionLineageKind
        record, seen, delegated = self.db.sessions.get(session_id), set(), False
        while record is not None and record.parent_session_id and record.session_id not in seen:
            seen.add(record.session_id)
            child = record.lineage_kind is SessionLineageKind.DELEGATE or record.source == "subagent"
            if not child and not self.db.lineage.is_compression_child(record):
                break
            delegated = delegated or child
            record = self.db.sessions.get(record.parent_session_id)
        if record is None:
            return None
        tip_id = self.db.lineage.tip(record.session_id)
        tip = self.db.sessions.get(tip_id) or record
        return Chat(
            session_id=str(tip.session_id), delegated=delegated,
            segments=frozenset(map(str, (*self.db.lineage.lineage(record.session_id), record.session_id, tip.session_id))),
            title=tip.title or record.title or "", project_id=tip.project_id or record.project_id or "",
            last_active=float(self.db.sessions.last_active(tip.session_id) or 0), turn_started_at=tip.turn_started_at)

    def of(self, process: Any) -> tuple[bool, Optional[Chat]]:
        """``(this profile's, its chat)``. What a finite run started belongs to the chat whose turn launched the run,
        for that chat's profile alone; to the run's own conversation when nothing launched it, or that chat is gone."""
        if process.launched_from_id:
            if _same_home(process.launched_from_home, self._home):
                launching = self.chat(process.launched_from_id)
                if launching is not None:
                    return True, replace(launching, helper=_profile_name(process.profile_home))
            elif self._launched_elsewhere(process.launched_from_id, process.launched_from_home):
                return False, None
        owner = self._stored_owner(self.db, (process.parent_session_id or "", process.session_key or ""), self._namespaces)
        chat = self.chat(owner) if owner else None
        if chat is not None:
            return True, chat
        return bool(process.profile_home) and _same_home(process.profile_home, self._home), None

    def _launched_elsewhere(self, session_id: str, home: str) -> bool:
        """Whether another profile lists the process, under the chat its launch link names. Unless that is certain it is
        listed here: twice is better than nowhere."""
        if (session_id, home) not in self._elsewhere:
            found = False
            try:
                profile = _profile_name(home)
                if profile:
                    with self._stores.open(profile) as db:
                        found = db is not None and ChatLookup(self._stores, profile, db).chat(session_id) is not None
            except Exception:
                logger.debug("The launching chat's profile could not be read", exc_info=True)
            self._elsewhere[session_id, home] = found
        return self._elsewhere[session_id, home]

    def mine(self, processes: Iterable[Any]) -> list[tuple[Any, Optional[Chat]]]:
        return [(process, chat) for process in processes for ours, chat in (self.of(process),) if ours]


def _same_home(a: str | Path, b: str | Path) -> bool:
    from hermes_constants import hermes_home_key
    return hermes_home_key(a) == hermes_home_key(b)


# ── what runs ────────────────────────────────────────────────────────────────


def running_processes() -> list[Any]:
    from terminal_backends.process_registry import process_registry
    listed = (process_registry.get(entry.get("session_id")) for entry in process_registry.list_sessions())
    return [process for process in listed if process is not None and not process.exited]


_memory_lock = threading.Lock()
_memory: tuple[float, dict[int, int], dict[int, list[int]]] = (float("-inf"), {}, {})


def tree_memory(pid: Optional[int]) -> Optional[int]:
    """Resident bytes of a process and everything under it; None when it cannot be read. The process table is read at
    most every few seconds, however many processes and clients ask."""
    if not pid:
        return None
    import psutil
    global _memory
    with _memory_lock:
        read_at, sizes, children = _memory
        if time.monotonic() - read_at > _MEMORY_TTL_S:
            sizes, children = {}, {}
            for process in psutil.process_iter(["ppid"]):
                children.setdefault(process.info["ppid"], []).append(process.pid)
            _memory = (time.monotonic(), sizes, children)
        total, queue, seen = 0, [pid], set()
        while queue:
            current = queue.pop()
            if current in seen:
                continue
            seen.add(current)
            if current not in sizes:
                try:
                    sizes[current] = psutil.Process(current).memory_info().rss
                except psutil.Error:
                    sizes[current] = 0
            total += sizes[current]
            queue.extend(children.get(current, ()))
        return total or None


def process_row(process: Any, chat: Optional[Chat], project_name: str) -> dict:
    from agent.redact import redact_sensitive_text
    return {
        "process_id": process.id, "session_id": chat.session_id if chat else None,
        "session_title": chat.title if chat else "", "from_subagent": bool(chat and chat.delegated),
        "helper": chat.helper or None if chat else None,
        "project_id": chat.project_id or None if chat else None, "project_name": project_name,
        "label": redact_sensitive_text(process.label),
        "command": redact_sensitive_text(process.command, code_file=True)[:400], "kind": process.kind,
        # A job that is to serve is not up yet.
        "address": redact_sensitive_text(process.address) or None if process.kind != JOB else None,
        "keep_running": process.keep_running, "started_at": process.started_at,
        "memory_bytes": tree_memory(process.pid) if process.pid_scope == "host" else None,
    }


def project_names(profile: Optional[str], home: Path, ids: Iterable[str]) -> dict[str, str]:
    """Names of the profile's projects; one that cannot be read has none."""
    wanted = {project_id for project_id in ids if project_id}
    if not wanted:
        return {}
    from hermes_cli import projects_db
    with projects_db.connect_closing() as conn:
        found = {project_id: projects_db.get_project(conn, project_id, profile=_agent_name(profile, home)) for project_id in wanted}
    return {project_id: project.name for project_id, project in found.items() if project is not None}


def _profile_name(home: str | Path) -> str:
    from hermes_constants import profile_name_for_home
    return profile_name_for_home(str(home)) or ""


def _agent_name(profile: Optional[str], home: Path) -> str:
    return profile or _profile_name(home) or "default"


# ── what ended ───────────────────────────────────────────────────────────────


def follow_up_pending(process: Any, chat: Optional[Chat]) -> bool:
    """The process ended and the chat's turn about it is still to come or running."""
    from terminal_backends.process_registry import process_registry
    if chat is None or not process.exited or process._retained_result or not process.notify_on_complete:
        return False
    if chat.helper:
        return False  # its notices go to the run's own conversation
    if chat.delegated and not process.handoff_note:
        return False  # a subagent's notices never reach the chat
    if process.follow_up_at:
        if chat.turn_started_at is not None:
            return True
        return chat.last_active <= process.follow_up_at and time.time() - process.follow_up_at < FOLLOW_UP_START_S
    if process_registry.is_completion_consumed(process.id):
        return False
    queue = process_registry.completion_queue
    runner_ref = getattr(sys.modules.get("gateway.run"), "_gateway_runner_ref", None)
    runner = runner_ref() if callable(runner_ref) else None
    if runner is not None:
        return process.id in getattr(runner, "_live_process_watchers", ())
    with queue.mutex:
        return any(isinstance(event, dict) and event.get("session_id") == process.id for event in queue.queue)


def ended_processes(home: Path) -> list[Any]:
    """Finished processes that name a kind, this run's and the ones this profile keeps a receipt of."""
    from terminal_backends.process_registry import process_registry
    from terminal_backends.process_registry_results import ended_with_kind
    with process_registry._lock:
        tracked = {p.id: p for p in (*process_registry._finished.values(), *process_registry._running.values())}
    receipts = [p for p in ended_with_kind(home) if p.id not in tracked]
    live = [p for p in tracked.values() if p.kind != UNKNOWN and not p.sandbox_key and (p.exited or p.ready_at)]
    return [*live, *receipts]


def finished_row(process: Any, chat: Optional[Chat]) -> Optional[dict]:
    """What a client may still have to show of a job that ended, or of a service that was to be kept and is gone.
    ``announce``: no turn of the chat speaks of it, so the client marks the chat finished."""
    from terminal_backends.process_registry import process_registry
    if chat is None or stopped_on_purpose(process) or (chat.delegated and not process.handoff_note):
        return None
    base = {"process_id": process.id, "session_id": chat.session_id, "command": process.command[:200],
            "label": process.label, "exit_code": process.exit_code, "announce": False, "failed": False, "event_id": process.id}
    if chat.helper and process.kind == JOB and not process.persist_on_release:
        return None  # the run's own step: it ended with the run, whose result the chat gets
    if chat.helper and process.kind == SERVICE and not process.exited:
        return None  # nor is it news that a server of the run came up
    if process.kind == SERVICE:
        if process.exited and process.keep_running and process.exited_at:
            return {**base, "kind": SERVICE, "ended_at": process.exited_at, "reason": _reason(process)}
        if not process.ready_at or process.exited:
            return None
        return {**base, "kind": JOB, "event_id": f"{process.id}:ready", "ended_at": process.ready_at, "reason": "ready",
                "announce": chat.last_active <= process.ready_at and chat.turn_started_at is None}
    if process.kind != JOB or not process.exited or not process.exited_at or follow_up_pending(process, chat):
        return None
    # A turn that was running, or came later, has spoken since; the agent that read the result has it.
    spoken = chat.last_active > process.exited_at or chat.turn_started_at is not None
    failed = job_failed(process)
    if spoken and (process._retained_result or not failed):
        return None
    if not process.follow_up_at and not cut_short(process) and process_registry.is_completion_consumed(process.id):
        return None
    return {**base, "kind": JOB, "ended_at": process.exited_at, "failed": failed, "reason": _reason(process),
            "announce": not spoken and not process.follow_up_at}


def _reason(process: Any) -> str:
    if process.termination_source == "gateway_shutdown":
        return "gateway_stopped"
    return "lost" if cut_short(process) else "exited"


# ── settling ─────────────────────────────────────────────────────────────────


def still_settled(ids: Iterable[str], last_active: float, message_count: int, home: Path, marks: Mapping[Path, list[Mark]],
                  *, pinned: bool = False) -> bool:
    """The user settled this chat and nothing has happened in it since. A pin keeps it open, unless the client took it off."""
    ids = set(ids)
    return any(
        ids & mark.ids and last_active <= mark.last_active + 1 and message_count <= mark.message_count
        and (mark.unpinned or not pinned)
        for mark in marks.get(home, ()))


@dataclass
class Settled:
    """What became of the settled chats' processes."""

    stopped: list[dict] = field(default_factory=list)
    kept: list[dict] = field(default_factory=list)
    failed: list[dict] = field(default_factory=list)


@dataclass(frozen=True, slots=True)
class _Project:
    name: str
    open_chats: int
    #: ``(process, chat)`` of the whole project, whichever agent's chat started it.
    processes: list


class SettleRun:
    """Stop what the just settled chats leave running. Without a project a chat's services are its own; in a project
    they belong to all its chats, and stop with the last one. Whatever cannot be confirmed stays up."""

    def __init__(self, stores: Stores, profile: Optional[str], marks: Iterable[Mark]) -> None:
        self.stores, self.profile = stores, profile
        self.marks: dict[Path, list[Mark]] = {}
        for mark in marks:
            home = self._home_or_none(mark.profile)
            if home is not None:
                self.marks.setdefault(home, []).append(mark)
        self.result = Settled()
        self._done: set[str] = set()

    def _home_or_none(self, profile: Optional[str]) -> Optional[Path]:
        try:
            return Path(self.stores.home(profile or None)).resolve()
        except (OSError, ValueError):  # no such profile here: none of its chats is known to be settled
            return None

    def run(self, session_ids: Iterable[str]) -> Settled:
        with self.stores.open(self.profile) as db:
            if db is None:
                raise RuntimeError("the profile's session store is unavailable")
            lookup = ChatLookup(self.stores, self.profile, db)
            owned = lookup.mine(running_processes())
            for session_id in dict.fromkeys(session_ids):
                chat = lookup.chat(session_id)
                if chat is None:
                    continue
                theirs = [(p, c) for p, c in owned if c is not None and c.session_id == chat.session_id]
                try:
                    self._settle(chat, theirs, db)
                except Exception:
                    logger.warning("Settling %s: its project's open chats could not be confirmed; its services stay up",
                                   chat.session_id, exc_info=True)
                    self._keep(theirs, "unconfirmed")
        return self.result

    def _settle(self, chat: Chat, theirs: list, db: Any) -> None:
        row = db.sessions.get(chat.session_id)
        home = Path(self.stores.home(self.profile)).resolve()
        if row is None or not still_settled(chat.segments, chat.last_active, row.message_count or 0, home, self.marks):
            self._keep(theirs, "chat_open")
            return
        project = self._project(chat.project_id) if chat.project_id else None
        if project is not None and project.open_chats:
            self._keep(theirs, "project", project)
        else:
            self._stop([*theirs, *(project.processes if project else ())])
        from terminal_backends.process_registry import process_registry
        for process, _ in theirs:
            if not process.exited:
                process_registry.mute_notices(process)

    def _project(self, project_id: str) -> _Project:
        from hermes_cli import projects_db
        from persistence.conversation.sessions import SessionOrder, SessionQuery, SessionWindow
        own = _agent_name(self.profile, Path(self.stores.home(self.profile)))
        with projects_db.connect_closing() as conn:
            project = projects_db.get_project(conn, project_id, profile=own)
        profiles: list[Optional[str]] = [self.profile]
        profiles += [name for name in (project.agents if project else ()) if name != own]
        open_chats, processes = 0, []
        for profile in profiles:
            home = Path(self.stores.home(profile)).resolve()
            with self.stores.open(profile) as db:
                if db is None:
                    raise RuntimeError("a session store of the project is unavailable")
                rows = db.sessions.list_sessions(
                    SessionQuery(order=SessionOrder.LAST_ACTIVE, min_message_count=1, exclude_sources=_NO_CHAT_SOURCES),
                    SessionWindow(limit=None),
                    compact_rows=True, include_preview=False)
                for entry in rows:
                    session = entry.session
                    if session.project_id != project_id:
                        continue
                    ids = {str(i) for i in (session.session_id, entry.lineage_root_id, *entry.lineage_ids) if i}
                    active = float(entry.last_active or session.started_at or 0)
                    if not still_settled(ids, active, session.message_count or 0, home, self.marks, pinned=bool(session.pinned)):
                        open_chats += 1
                owned = ChatLookup(self.stores, profile, db).mine(running_processes())
                processes += [(p, c) for p, c in owned if c is not None and c.project_id == project_id]
        return _Project(project.name if project else "", open_chats, processes)

    def _report(self, process: Any, chat: Optional[Chat], **more: Any) -> dict:
        self._done.add(process.id)
        return {"process_id": process.id, "session_id": chat.session_id if chat else None, "kind": process.kind, **more}

    def _keep(self, owned: Iterable, reason: str, project: Optional[_Project] = None) -> None:
        self.result.kept += [
            self._report(p, c, reason=reason,
                         project_name=project.name if project else "", open_chats=project.open_chats if project else 0)
            for p, c in owned if p.id not in self._done and p.kind == SERVICE]

    def _stop(self, owned: Iterable) -> None:
        from terminal_backends.process_registry import process_registry
        for process, chat in owned:
            if process.id in self._done or process.exited or process.kind != SERVICE:
                continue
            # First, not with the kill: its end can be told before the kill returns, and would wake the settled chat.
            process_registry.mute_notices(process)
            outcome = process_registry.kill_process(process.id, source="chat.settled")
            if outcome.get("status") in {"killed", "already_exited"} and "scope_stop_failed" not in outcome:
                self.result.stopped.append(self._report(process, chat))
            else:
                self.result.failed.append(self._report(process, chat, error=str(outcome.get("error") or "")))


# ── one process ──────────────────────────────────────────────────────────────


def owned_process(stores: Stores, profile: Optional[str], process_id: str, session_id: Optional[str]) -> Optional[Any]:
    """The running process, when it belongs to that chat of that profile; without a chat, to the profile alone."""
    process = next((p for p in running_processes() if p.id == process_id), None)
    if process is None:
        return None
    with stores.open(profile) as db:
        if db is None:
            return None
        ours, chat = ChatLookup(stores, profile, db).of(process)
    if not ours or (session_id not in chat.segments if chat else bool(session_id)):
        return None
    return process
