"""Kind, readiness and Keep running on ``ProcessRegistry`` (``process_kind`` says what they mean)."""

from __future__ import annotations

import time
from contextlib import suppress
from typing import TYPE_CHECKING, Any, Optional

from agent.redaction.cut import clean_cut
from hermes_constants import reset_hermes_home_override, set_hermes_home_override
from terminal_backends.process_kind import DECLARABLE_KINDS, JOB, SERVICE, explicit_address
from terminal_backends.process_registry_results import raw_output_tail, result_path, save_completed_result, secret_hider
from utils.text import strip_ansi

_READY_LINE_CARRY = 4096


class ProcessKindMixin:
    if TYPE_CHECKING:  # ``ProcessRegistry``'s
        _completion_consumed: set[str]

        def get(self, session_id: str) -> Any: ...
        def _write_checkpoint(self, extra_entries: Optional[list[dict[str, Any]]] = None) -> Any: ...

    def _note_ready(self, session: Any, new_text: str) -> None:
        """Turn a job into a service on the line that holds its ready pattern. Chunks split lines, so the unfinished
        last line is carried over to the next one."""
        if session.kind != JOB or not session.ready_pattern or session.ready_at:
            return
        seen = session._ready_carry + new_text
        line = next((line for line in strip_ansi(seen).splitlines() if session.ready_pattern in line), None)
        if line is None:
            session._ready_carry = seen.rpartition("\n")[2][-_READY_LINE_CARRY:]
            return
        session._ready_carry = ""
        with session._lock:
            if session.exited or session.kind != JOB:
                return
            session.kind, session.ready_at = SERVICE, time.time()
            session.address = session.address or explicit_address(line)
        self._persist_change(session)

    def set_kind(self, session_id: str, kind: str, address: str = "", label: str = "") -> Optional[Any]:
        """Declare a running process's kind; None when it is not running. A job that becomes a service is ready."""
        if kind not in DECLARABLE_KINDS:
            raise ValueError(f"unknown process kind: {kind}")
        session = self.get(session_id)
        if session is None:
            return None
        with session._lock:
            if session.exited:
                return None
            if session.kind == JOB and kind == SERVICE:
                session.ready_at = time.time()
            elif session.kind != JOB and kind == JOB:
                session.ready_at, session.ready_pattern = 0.0, ""
            session.kind = kind
            session.address = address or session.address
            session.label = label or session.label
        self._persist_change(session)
        return session

    def set_keep_running(self, session_id: str, keep: bool) -> Optional[Any]:
        """Whether the agent's own clean-up leaves this process up; None when it is not running. Settling its chat stops it."""
        session = self.get(session_id)
        if session is None or session.exited:
            return None
        session.keep_running = bool(keep)
        self._persist_change(session)
        return session

    def mute_notices(self, session: Any) -> None:
        """End a process's notices to its chat: no exit turn, no pattern match, no heartbeat. The process runs on."""
        session._watch_disabled = True
        session.heartbeat_seconds = 0
        session.notify_on_complete = False
        self._completion_consumed.add(session.id)

    def _persist_change(self, session: Any) -> None:
        """In each home whose checkpoint may name this process: recovery takes the first record it meets, launch
        profile first, and the file written at the spawn is the owning profile's."""
        for home in {None, session.profile_home or None}:
            token = set_hermes_home_override(home)  # health: allow HX016 -- picks the checkpoint file, runs nothing else
            try:
                self._write_checkpoint()
            finally:
                reset_hermes_home_override(token)

    @staticmethod
    def _record_lost(session: Any) -> None:
        """Keep a receipt of a job, or of a service that was to be kept, that vanished while no one could collect its
        exit. A receipt already there is from the run that did see it end."""
        if session.kind != JOB and not session.keep_running:
            return
        with suppress(OSError):
            if result_path(session).exists():
                return
        session.completion_reason, session.exited_at = "lost", session.exited_at or time.time()
        save_completed_result(session)

    @staticmethod
    def _list_entry(s: Any, task_id: Optional[str], session_key: Optional[str]) -> dict:
        """One ``list_sessions`` row."""
        from terminal_backends.process_registry import _WSL_CHAIN_NOTE  # health: allow PLC0415 -- the registry imports this module
        entry = {
            "session_id": s.id,
            "command": s.command[:clean_cut(s.command, 200, secret_hider(None), keep="head")],
            "cwd": s.cwd,
            "pid": s.pid,
            "owner_task_id": s.owner_task_id,
            "started_at": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(s.started_at)),
            "uptime_seconds": int(time.time() - s.started_at),
            "status": "exited" if s.exited else "running",
            "kind": s.kind,
            "output_preview": raw_output_tail(s, 200),
        }
        # Flag processes surfaced only because they share the gateway session (not the current task) —
        # these are the long-lived background processes a user may have forgotten about (#29177).
        if task_id and session_key and s.owner_task_id != task_id and s.session_key == session_key:
            entry["session_scoped"] = True
        if s.wsl_chain:
            entry["wsl_chain"] = True
            entry["wsl_note"] = _WSL_CHAIN_NOTE
        # Trigger metadata for goal-loop judges (a watcher may never exit).
        if s.watch_patterns and not s._watch_disabled:
            entry.update(watch_patterns=list(s.watch_patterns), watch_hit=s._watch_hits > 0)
        for name in ("notify_on_complete", "persist_on_release", "keep_running", "address", "detached"):
            if value := getattr(s, name):
                entry[name] = value
        if s.exited:
            entry.update(exit_code=s.exit_code, exited_at=s.exited_at, completion_reason=s.completion_reason)
        return entry
