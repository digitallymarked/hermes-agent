"""Whether a chat's last answer was seen: the evidence the idle settle sweep asks for.

The sweep (``session_retention.run_auto_settle``) settles a chat only when the store knows it was read. The unread
flag's watermark says so for a chat some client tracked, but the Desktop keeps its unread state to itself, and
stamping ``last_read_at`` on its behalf would turn the chat unread with its next answer, for every client. So the
store's owner keeps a sighting of its own (``session_retention.note_chat_seen``) of the one chat a client's
``client.activity`` report says its user is ``reading``: when the report comes, and when a turn of that chat ends
under it. Unknown is not seen. The rest of a report says whom a notification can reach, a window in the background
or a chat beside the one in use included, and typing into a session is not reading it: the user may have moved to
another chat before the answer came. A chat read only where no client says so (a messaging platform, the classic
CLI, an older app) has no sighting, so the sweep leaves it.

Kept only while the profile's sweep is on as this process last saw it (``session_retention.auto_settle_on``): with
it off nothing is read or written.
"""
import asyncio
import logging
import time

from gateway.session_persistence import authority_persistence
from gateway.session_presence import attached_authority
from gateway.session_viewer_close import _physical_target
from session_retention import auto_settle_on, note_chat_seen

logger = logging.getLogger(__name__)

#: A user last at the client this long ago is no longer in front of it: the Desktop's own cutoff for claiming a session.
AT_IT_SECONDS = 60.0


def seen_in_report(connection, params) -> None:
    """An accepted ``client.activity`` report: note the session it says its user is reading. One this connection is
    attached to in no profile, or in more than one, names no chat."""
    session_id = params.get('reading')
    authority = attached_authority(connection.authority, connection.transport, session_id) if session_id else None
    if authority is not None:
        note_if_seen(authority, session_id)


def note_if_seen(authority, session_id) -> None:
    """On the loop, from a report or once a turn of *session_id* ended: record it as seen if a user is reading it now.
    Nobody waits for the record, as a store held by another writer can take long: a report shares its lane with
    Stop. One thread writes them in turn, and a chat already waiting for it waits once."""
    if not (_is_read(authority, session_id) and auto_settle_on(authority_persistence(authority).scope.profile_dir)):
        return
    waiting = getattr(authority, '_readings', None)
    if waiting is None:
        waiting = authority._readings = set()
    waiting.add(session_id)
    task = getattr(authority, '_reading_task', None)
    if task is None or task.done():
        authority._reading_task = asyncio.create_task(_record_each(authority, waiting))


def _is_read(authority, session_id) -> bool:
    """Whether an attached client's last report says its user is reading *session_id*, last at it within ``AT_IT_SECONDS``."""
    live = authority.sessions.get(session_id)
    now = time.monotonic()
    for actor in list(live.subscribers.values()) if live is not None else ():
        transport = authority.events.get(actor.transport_id)
        presence = getattr(transport, 'client_presence', None)
        idle = None if presence is None else presence.reading(session_id, now)
        if idle is not None and idle < AT_IT_SECONDS and attached_authority(authority, transport, session_id) is authority:
            return True
    return False


async def _record_each(authority, waiting) -> None:
    while waiting:
        await asyncio.to_thread(_record, authority, waiting.pop())


def _record(authority, session_id) -> None:
    """Blocking. Never raises: losing a sighting only leaves the chat unsettled."""
    try:
        note_chat_seen(authority_persistence(authority), _physical_target(authority, session_id) or session_id,
                       still_seen=lambda: _is_read(authority, session_id))
    except Exception:
        logger.debug('Sighting of %s not recorded', session_id, exc_info=True)
