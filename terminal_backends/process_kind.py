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
from urllib.parse import urlsplit

LABEL_CHARS, ADDRESS_CHARS = 60, 300
JOB, SERVICE, UNKNOWN = "job", "service", "unknown"
DECLARABLE_KINDS = (JOB, SERVICE)

# A kill that ended work nobody asked to end: the job did not finish, and its chat must hear of it.
_CUT_SHORT_SOURCES = frozenset({"gateway_shutdown", "gateway_turn_timeout", "agent_close", "kill_all"})
_URL = re.compile(r"https?://[^\s'\"<>|)\]}]+")
_HOST_PORT = re.compile(r"(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:]+\]):[0-9]{1,5}")


@dataclass(frozen=True, slots=True)
class Declared:
    """What a launch says of its process."""

    kind: str = UNKNOWN
    ready_pattern: str = ""
    label: str = ""
    address: str = ""

    def __post_init__(self) -> None:
        if self.kind not in (*DECLARABLE_KINDS, UNKNOWN):
            raise ValueError(f"unknown process kind: {self.kind}")

    def fields(self) -> dict[str, str]:
        """As ``ProcessSession`` holds it."""
        return {"kind": self.kind, "ready_pattern": self.ready_pattern, "label": clean_label(self.label),
                "address": clean_address(self.address)}


UNDECLARED = Declared()


def clean_label(text: str) -> str:
    """*text* as one short line without control or direction characters."""
    line = "".join(" " if char.isspace() else char for char in text if char.isspace() or char.isprintable())
    line = " ".join(line.split())
    return line if len(line) <= LABEL_CHARS else line[:LABEL_CHARS - 1].rstrip() + "…"


def clean_address(text: str) -> str:
    """*text* when it is an http(s) URL or a plain ``host:port`` and carries no login, else "". Never looked up."""
    text = text.strip()
    if len(text) > ADDRESS_CHARS or not text.isascii() or not text.isprintable() or " " in text:
        return ""
    if _HOST_PORT.fullmatch(text):
        return text
    try:
        url = urlsplit(text)
        port_ok = url.port is None or url.port > 0  # reading a port that is no number raises
    except ValueError:
        return ""
    if url.scheme not in ("http", "https") or not url.hostname or "@" in url.netloc or "\\" in text or not port_ok:
        return ""
    return text


def explicit_address(text: str) -> str:
    """The first http(s) URL written in *text*, "" without one. Only for text that names the service's own address."""
    found = _URL.search(text)
    return clean_address(found.group(0).rstrip(".,;:")) if found else ""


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
