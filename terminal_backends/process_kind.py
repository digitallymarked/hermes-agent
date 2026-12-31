"""What a background process is for (``ProcessSession.kind``), and what follows from it.

``job``: finite work somebody waits for. ``service``: meant to stay up (dev server, watcher, tunnel, database).
``unknown``: nobody said. The launcher declares it; it is never inferred from the command, its ports, its age or its
notification flags. A combined build-then-serve command is a ``job`` until it is ready, then a ``service``: on the first
output line holding its declared ``ready_pattern``, or when the agent says so (``process_manage(action="set_kind")``).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

JOB, SERVICE, UNKNOWN = "job", "service", "unknown"
DECLARABLE_KINDS = (JOB, SERVICE)

# A kill that ended work nobody asked to end: the job did not finish, and its chat must hear of it.
_CUT_SHORT_SOURCES = frozenset({"gateway_shutdown", "gateway_turn_timeout", "agent_close", "kill_all"})
_URL = re.compile(r"https?://[^\s'\"<>|)\]}]+")


@dataclass(frozen=True, slots=True)
class Declared:
    """What a launch says of its process."""

    kind: str = UNKNOWN
    ready_pattern: str = ""

    def __post_init__(self) -> None:
        if self.kind not in (*DECLARABLE_KINDS, UNKNOWN):
            raise ValueError(f"unknown process kind: {self.kind}")


UNDECLARED = Declared()


def explicit_address(text: str) -> str:
    """The first http(s) URL written in *text*, "" without one. Only for text that names the service's own address."""
    found = _URL.search(text)
    return found.group(0).rstrip(".,;:") if found else ""


def cut_short(session: Any) -> bool:
    """The process ended because Hermes went away or cleaned up, not by itself and not because someone stopped it."""
    return session.completion_reason == "lost" or (
        session.completion_reason == "killed" and session.termination_source in _CUT_SHORT_SOURCES)


def stopped_on_purpose(session: Any) -> bool:
    return session.completion_reason == "killed" and not cut_short(session)


def job_failed(session: Any) -> bool:
    """A finished job that did not do what it was started for. One that was to become a service and ended before it was
    ready failed whatever its exit code."""
    return cut_short(session) or session.exit_code not in (0, None) or bool(session.ready_pattern and not session.ready_at)
