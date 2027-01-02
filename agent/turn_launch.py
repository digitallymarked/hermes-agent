"""Which conversation's turn started this ``hermes chat -q``, so that what the run leaves running belongs to that chat.

The gateway stamps every command a turn runs with :data:`TURN_LAUNCH_ENV`: the launching conversation's stored id and its
profile home, signed with a key only this gateway process holds. A finite run reads it from its own environment and hands
it back with its prompt (``launched_from``); the gateway takes it for what it says only when the signature is its own, and
commits the link with that admission. A process started in the admitted turn records it (``ProcessSession.launched_from_*``).

A person's shell carries no stamp. One that is forged, altered or left over from an earlier gateway proves nothing and is
dropped: the run goes on unlinked. A run a linked run starts carries the first one's link, so a whole chain belongs to the
chat it began in. Nothing is inferred from paths, titles, times or directories.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Optional

from hermes_constants import get_hermes_home

# The HERMES_SESSION_ prefix keeps it out of the shell snapshot that later commands source.
TURN_LAUNCH_ENV = "HERMES_SESSION_LAUNCH"
_LIMIT = 8192
_key = secrets.token_bytes(32)


@dataclass(frozen=True, slots=True)
class Launch:
    session_id: str
    #: Home of the launching conversation's profile.
    home: str


_launch: ContextVar[Optional[Launch]] = ContextVar("turn_launch", default=None)


def _signature(body: bytes) -> str:
    return hmac.new(_key, body, hashlib.sha256).hexdigest()


def sign(launch: Launch) -> str:
    body = base64.urlsafe_b64encode(json.dumps([launch.session_id, launch.home]).encode())
    return f"{body.decode()}.{_signature(body)}"


def verified(stamp: Any) -> Optional[Launch]:
    """The link *stamp* names when this process signed it, else None."""
    if not isinstance(stamp, str) or len(stamp) > _LIMIT or not stamp.isascii():
        return None
    body, _, signature = stamp.partition(".")
    if not hmac.compare_digest(signature, _signature(body.encode())):
        return None
    session_id, home = json.loads(base64.urlsafe_b64decode(body))
    return Launch(session_id, home)


def current_launch() -> Optional[Launch]:
    """The link of the running turn: who launched the finite run it answers."""
    return _launch.get()


def stamp_launch(env: dict[str, str]) -> None:
    """Say in a turn's child environment whose turn it is. *env* already names the turn's own session."""
    session_id = env.get("HERMES_SESSION_ID", "")
    launch = current_launch() or (Launch(session_id, str(get_hermes_home())) if session_id else None)
    if launch is None:
        env.pop(TURN_LAUNCH_ENV, None)  # never an inherited one
    else:
        env[TURN_LAUNCH_ENV] = sign(launch)


def launch_field() -> dict[str, str]:
    """``launched_from`` of a finite run's submission: this process's own stamp, if it carries one."""
    stamp = os.environ.get(TURN_LAUNCH_ENV)
    return {"launched_from": stamp} if stamp else {}


def admit_launch(params: dict) -> dict:
    """Wire field -> the committed ``launched_from_v1``; ``{}`` for a stamp that proves nothing."""
    launch = verified(params.get("launched_from")) if params.get("finite") is True else None
    return {"launched_from_v1": {"session_id": launch.session_id, "home": launch.home}} if launch else {}


@contextmanager
def launch_scope(committed: Optional[dict]) -> Iterator[None]:
    """Bind an admission's link for its execution; without one, none is inherited."""
    token = _launch.set(Launch(committed["session_id"], committed["home"]) if committed else None)
    try:
        yield
    finally:
        _launch.reset(token)
