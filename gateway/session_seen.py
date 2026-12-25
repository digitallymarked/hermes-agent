"""Whether a chat's last answer was seen: the evidence the idle settle sweep asks for.

The sweep (``session_retention.run_auto_settle``) settles a chat only when the store knows it was read. The unread
flag's watermark says so for a chat some client tracked, but the Desktop keeps its unread state to itself, and
stamping ``last_read_at`` on its behalf would turn the chat unread with its next answer, for every client. So the
store's owner keeps a sighting of its own (``AUTO_SETTLE_SEEN_PREFIX``), from what its clients already tell it
(``session_presence``): a ``client.activity`` report that puts its user in front of one session, and a client whose
report still names that session alone when its turn ends. Unknown is not seen. Typing into a session is not a
sighting: the user may have moved to another chat before the answer came. Nor is a window showing several chats:
the app marks the ones it is not focused on unread, and a report does not say which has the focus. A chat read only
where no client reports (a messaging platform, the classic CLI) has no sighting, so the sweep leaves it.

Kept only while the profile's sweep is on as this process last saw it (``session_retention.auto_settle_on``): with
it off nothing is read or written. One record per chat, rewritten only when the chat has activity it does not cover.
"""
import asyncio
import logging
import time

from gateway.session_persistence import authority_persistence
from gateway.session_presence import attached_authority
from gateway.session_viewer_close import _physical_target
from persistence.housekeeping.maintenance import AUTO_SETTLE_SEEN_PREFIX
from session_retention import auto_settle_on

logger = logging.getLogger(__name__)

#: A user last at the client this long ago is no longer in front of it: the Desktop's own cutoff for claiming a session.
AT_IT_SECONDS = 60.0


def _sweep_on(authority) -> bool:
    return auto_settle_on(authority_persistence(authority).scope.profile_dir)


def _record(authority, session_id) -> None:
    """Blocking: the live *session_id* is in front of its user now. Never raises: a sighting is the sweep's
    evidence, and losing one only leaves the chat unsettled; it must not fail the report or the turn it rides on."""
    try:
        store = authority_persistence(authority)
        target = _physical_target(authority, session_id) or session_id
        key = AUTO_SETTLE_SEEN_PREFIX + target
        last_active, seen = store.sessions.last_active(target), store.state_meta.get(key)
        if last_active is not None and (seen is None or float(seen) < last_active):
            store.state_meta.set(key, str(time.time()))
    except Exception:
        logger.debug('Sighting of %s not recorded', session_id, exc_info=True)


async def seen_in_report(connection, params) -> None:
    """An accepted ``client.activity`` report: record the attached session it puts its user in front of. A window
    that cannot get its user's attention for the session (``can_alert`` false), a user away from the device, and a
    session this connection is attached to in no profile, or in more than one, are not sightings."""
    if getattr(connection.transport, 'client_presence', None) is None:
        return  # a transport that keeps no presence accepted the report without reading it
    if params.get('away') or params.get('can_alert') is False or params['idle_seconds'] >= AT_IT_SECONDS:
        return
    if len(params['sessions']) != 1:
        return
    session_id = params['sessions'][0]
    authority = attached_authority(connection.authority, connection.transport, session_id)
    if authority is not None and _sweep_on(authority):
        await asyncio.to_thread(_record, authority, session_id)


def seen_at_turn_end(authority, session_id) -> None:
    """Blocking, on the settlement worker once the turn's completion is published: record a sighting when a client's
    current report names this session alone, can alert for it, and has its user at the device within ``AT_IT_SECONDS``."""
    live = authority.sessions.get(session_id)
    if live is None or not _sweep_on(authority):
        return
    now = time.monotonic()
    for actor in list(live.subscribers.values()):
        transport = authority.events.get(actor.transport_id)
        presence = getattr(transport, 'client_presence', None)
        if presence is None or attached_authority(authority, transport, session_id) is not authority:
            continue
        seen_here = presence.read(authority.profile_id, session_id, now)
        if seen_here is None:
            continue
        idle, _basis, can_alert = seen_here
        if can_alert is True and idle < AT_IT_SECONDS and presence.shows_only(session_id):
            _record(authority, session_id)
            return
