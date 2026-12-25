"""Post-commit work of the session delete, prune and archive verbs, and the automatic archive, settle and prune passes, over the persistence contracts.

A delete or prune verb returns the ids it removed; its caller runs ``after_sessions_removed`` right after the verb commits: the ``on_session_delete`` plugin hook, then retired-media collection, then transcript-file removal. An archive that hid rows runs ``emit_session_deleted`` with ``reason="archive"``. The plugin dispatch, the media release and the spillover reference scan are application services, imported where they run.
"""

from __future__ import annotations

import logging
import os
import time
from dataclasses import replace
from pathlib import Path
from typing import Any, Callable, Optional, Sequence

from hermes_startup_watchdog import report_startup_progress
from persistence.core.admin import AdminUnsupported, StoreAdmin
from persistence.core.artifacts import SessionArtifacts
from persistence.core.identity import SessionId
from persistence.conversation.sessions import INTERNAL_LISTING_SOURCES, SessionOrder, SessionQuery, SessionWindow
from persistence.housekeeping.maintenance import (
    AUTO_PRUNE_STALE_OPEN_SOURCES, AUTO_SETTLE_CONFIG_KEY, AUTO_SETTLE_FAILED_PREFIX, AUTO_SETTLE_SEEN_PREFIX,
    AUTO_SETTLE_SINCE_KEY, PruneCriteria,
)

# caplog tests pin the "hermes_state" logger name.
logger = logging.getLogger("hermes_state")

#: The automatic VACUUM runs only when more than this fraction of the store's pages is free.
AUTO_VACUUM_MIN_FREELIST_RATIO = 0.25


def emit_session_deleted(store_home, deleted_ids, *, reason, primary=None, sessions_dir=None):
    """Fire ``on_session_delete`` after a committed delete or deliberate archive.

    Call right after the write commits (before follow-up cleanup that can raise), with the ids it removed or, for ``reason="archive"``, hid. *primary* is the session the caller asked for; without it the first id stands in (bulk sweeps). ``deleted_ids`` rides along when more than one row went. Dispatch runs under the store's own profile home *store_home*, so a process touching another profile's store reaches THAT profile's plugins. Late-bound and fail-open: never breaks the delete.
    """
    ids = sorted({sid for sid in (deleted_ids or ()) if isinstance(sid, str) and sid})
    if not ids:
        return
    try:
        from hermes_cli.lifecycle import invoke_hook
        from hermes_constants import (
            get_hermes_home, profile_name_for_home, reset_hermes_home_override, set_hermes_home_override,
        )

        home = os.path.abspath(os.fspath(store_home))
        profile = profile_name_for_home(home)
        payload: dict = {"session_id": primary if primary in ids else ids[0], "reason": reason, "profile": profile}
        if len(ids) > 1:
            payload["deleted_ids"] = ids
        if sessions_dir is not None:
            payload["sessions_dir"] = str(sessions_dir)
        rebind = profile is not None and os.path.realpath(home) != os.path.realpath(get_hermes_home())
        # health: allow HX016 -- main's on_session_delete dispatch binds the store's whole profile, as it does at the pin
        token = set_hermes_home_override(home) if rebind else None
        try:
            invoke_hook("on_session_delete", **payload)
        finally:
            if token is not None:
                reset_hermes_home_override(token)
    except Exception:
        logger.warning("on_session_delete dispatch failed", exc_info=True)


def remove_session_files(sessions_dir: Optional[Path], session_ids: Sequence[str]) -> None:
    """Remove each id's ``<id>.json``/``.jsonl``, the legacy ``session_<id>.json`` snapshot, and gateway ``request_dump_<id>_*.json``, listing the directory once for the whole batch; OSError is swallowed so a filesystem hiccup never blocks a store operation. Every historical writer name is swept because a deleted session's snapshot can carry plaintext secrets."""
    if sessions_dir is not None:
        SessionArtifacts(Path(sessions_dir)).remove_for(SessionId(sid) for sid in session_ids)


def collect_retired_spillover(store, store_home) -> None:
    """Unlink retired archives (spillover, and the proactive prune's originals) no surviving message references (a branch or compression sibling sharing the pointer keeps it until it dies too), then drop the collected candidates. A candidate is a spillover basename or a ``cache/pruned/<name>`` reference. Unknown reference set for a directory: keep its files and candidates."""
    from session_rules.media import PRUNED_SUBDIR, SPILLOVER_SUBDIR
    from tools.results import referenced_spillover_names
    by_dir: dict[str, list[tuple[str, str]]] = {}
    for key, ref in store.admissions.retired_candidates("spillover"):
        subdir, name = (PRUNED_SUBDIR, ref[len(PRUNED_SUBDIR) + 1:]) if ref.startswith(PRUNED_SUBDIR + "/") else (SPILLOVER_SUBDIR, ref)
        by_dir.setdefault(subdir, []).append((key, name))
    done = []
    for subdir, rows in by_dir.items():
        archive_dir = Path(store_home) / subdir
        if (referenced := referenced_spillover_names(archive_dir)) is None:
            continue
        for key, name in rows:
            try:
                if name not in referenced:
                    (archive_dir / name).unlink(missing_ok=True)
            except OSError:
                continue  # stays a candidate for the next delete/prune pass
            done.append(key)
    if done:
        store.admissions.drop_retired_candidates(done)


def collect_retired_media(store, store_home) -> None:
    """Release retired media candidates no admission or retained transcript row owns, and drop the candidates whose file is gone; spillover candidates first. Synchronous store reads and writes: async callers run it off the event loop."""
    from gateway.session_ingress_media import release_unheld_media
    collect_retired_spillover(store, store_home)
    rows = store.admissions.retired_candidates("media")
    if rows:
        release_unheld_media(store, [reference for _key, reference in rows])
        gone = [key for key, reference in rows if not Path(reference["path"]).exists()]
        if gone:
            store.admissions.drop_retired_candidates(gone)


def after_sessions_removed(store, store_home, removed_ids: Sequence[str], *, reason: str, primary: Optional[str] = None,
                           sessions_dir: Optional[Path] = None) -> None:
    """The work a delete or prune runs after its write commits, in order: the plugin hook over *removed_ids*, retired-media collection (also when nothing was removed), then the transcript files of every removed id under *sessions_dir*."""
    try:
        emit_session_deleted(store_home, removed_ids, reason=reason, primary=primary, sessions_dir=sessions_dir)
        collect_retired_media(store, store_home)
    finally:
        if removed_ids:
            remove_session_files(sessions_dir, removed_ids)


def _finish_prune(store, store_home, sessions_dir, ids):
    try:
        after_sessions_removed(store, store_home, ids, reason="prune", sessions_dir=sessions_dir)
    except Exception as exc:
        exc.__dict__["committed_ids"] = ids
        raise


def prune_with_cleanup(store, store_home, sessions_dir, *args, **kwargs):
    """Finish committed batches even when a later write fails; retry cannot rediscover them."""
    try:
        outcome = store.maintenance.prune_sessions(*args, **kwargs)
    except BaseException as exc:
        if committed := getattr(exc, "committed_ids", ()):
            try:
                _finish_prune(store, store_home, sessions_dir, committed)
            except Exception as cleanup_error:  # health: allow BLE001 -- preserve the original prune error
                logger.warning("Cleanup after partial session prune failed: %s", cleanup_error)
        raise
    _finish_prune(store, store_home, sessions_dir, outcome.deleted_ids)
    return outcome


def archive_sessions(store, store_home, older_than_days: Optional[float] = None, source: Optional[str] = None, *,
                     criteria: PruneCriteria = PruneCriteria()) -> int:
    """Bulk soft-hide with the prune filter surface, archiving each match's lineage as a unit; idempotent. Returns the matches. Unarchived rows only unless ``criteria.archived`` says otherwise. A lineage is matched through its TIP only: an old compression ancestor never qualifies on its own age, or the fan-out would hide an open, recently active continuation."""
    criteria = replace(criteria, archived=False if criteria.archived is None else criteria.archived, lineage_tips_only=True)
    rows = store.maintenance.list_prune_candidates(older_than_days, source, criteria=criteria)
    for row in rows:
        change = store.sessions.set_archived(row.session_id, True)
        emit_session_deleted(store_home, change.archived_ids, reason="archive", primary=row.session_id)
    return len(rows)


def run_auto_archive(store, idle_days: float = 3, min_interval_hours: int = 24, exclude_pinned: bool = True) -> dict[str, Any]:
    """Idempotent, non-destructive auto-archive of sessions idle for ``idle_days``; the ``last_auto_archive`` state key gates runs within ``min_interval_hours``. Never raises."""
    result: dict[str, Any] = {"skipped": False, "archived": 0}
    try:
        now = time.time()
        try:
            last = float(store.state_meta.get("last_auto_archive") or 0.0)
        except (TypeError, ValueError):
            last = 0.0  # corrupt meta; treat as no prior run
        if last and now - last < min_interval_hours * 3600:
            result["skipped"] = True
            return result
        # Startup-watchdog lease: the archive sweep is I/O-bound (near-zero CPU),
        # which the watchdog's CPU fallback misreads as a parked deadlock.
        # No-op when the watchdog is not armed; never raises.
        report_startup_progress(900.0, phase="state_db_auto_archive")
        ids = () if idle_days is None else store.maintenance.list_idle_archive_candidates(idle_days, exclude_pinned=exclude_pinned)
        for session_id in ids:
            # Sweep provenance: a later compression/resume of this lineage un-hides it.
            store.maintenance.auto_archive_lineage(session_id)
        archived = result["archived"] = len(ids)
        # Record even a zero-archive run so we don't re-sweep every call.
        store.state_meta.set("last_auto_archive", str(now))
        if archived > 0:
            logger.info(
                "state.db auto-archive: archived %d session(s) idle >= %s days", archived, idle_days,
            )
    except Exception as exc:  # health: allow BLE001 -- the automatic archive never raises; the error rides in the result
        logger.warning("state.db auto-archive failed: %s", exc)
        result["error"] = str(exc)
    return result


#: Sources the idle settle sweep never touches: scheduled and delegated runs and the internal listings are not chats.
_NEVER_SETTLED_SOURCES = ("cron", "subagent", *INTERNAL_LISTING_SOURCES)


#: ``_auto_settle_seen`` of a store home swept with the idle settle off, so its start is known to be cleared.
_SWEPT_OFF = ""

#: What this process last saw of each store home's idle settle: the config version it was on under, or ``_SWEPT_OFF``.
_auto_settle_seen: dict[str, str] = {}


def auto_settle_days(config) -> Optional[float]:
    """``sessions.auto_settle_days`` of a loaded config as a period in days; 0 (off) for anything but a positive number.
    None when the config could not be read: the loader then serves its last good values, which say nothing of the
    switch as it stands, and neither the sweep nor its start acts on a switch nobody can read."""
    from hermes_cli.config_read_errors import FailedConfigRead
    if isinstance(config, FailedConfigRead):
        return None
    try:
        value = (config.get("sessions") or {}).get("auto_settle_days") or 0
        days = 0.0 if isinstance(value, bool) else float(value)
    except (AttributeError, TypeError, ValueError):
        return 0.0
    return days if days > 0 else 0.0


def _config_version(store_home) -> str:
    """The version of the config a home's idle settle is read from: every rewrite of the profile's user layer changes it."""
    from hermes_cli.config_store import ConfigStore
    return repr(ConfigStore.for_home(store_home).cas_version())


def auto_settle_due(store_home, config, *, between_sweeps: bool = False) -> bool:
    """Whether ``run_auto_settle`` has work on this home's store under the loaded *config*; never while that config could not be read. At a sweep: every time while it is on, and once after it is off, to clear its start, so an owner with the sweep off skips opening the store. ``between_sweeps``, the owner's look on every tick: only once the switch has moved under this process's eyes, that is on under a config it has not looked at (one ``stat``), or off after it saw it on. Seeing it off also drops what the process had seen, so no start is carried across the off even when another process owns the store and this one cannot clear it."""
    home = os.path.realpath(store_home)
    seen = _auto_settle_seen.get(home)
    days = auto_settle_days(config)
    if days is None:
        return False
    if days > 0:
        if between_sweeps:
            return seen != _config_version(store_home)
        # Another process may own the store and record the start, so that this one cleared it no longer holds.
        if seen == _SWEPT_OFF:
            del _auto_settle_seen[home]
        return True
    if between_sweeps:
        if not seen:
            return False
        del _auto_settle_seen[home]
    from persistence_assembly import profile_scope, store_exists
    # No store, no start to clear: opening one here would create it.
    return seen != _SWEPT_OFF and store_exists(profile_scope(home=Path(store_home)))


def auto_settle_on(store_home) -> bool:
    """Whether this process's last look at this home's idle settle saw it on. False before it has looked: an
    in-memory answer, for a caller that must cost nothing while the sweep is off."""
    return bool(_auto_settle_seen.get(os.path.realpath(store_home)))


def forget_auto_settle_switch(store_home) -> None:
    """A save by this process just switched this home's idle settle off. What the process saw of the switch no
    longer vouches for the start: the owner's next look clears it, or starts afresh if the sweep is on again by
    then. Nothing is opened or written here: the store may be another process's to write."""
    _auto_settle_seen.pop(os.path.realpath(store_home), None)


def note_chat_seen(store, session_id: SessionId, *, still_seen: Callable[[], bool] = lambda: True) -> None:
    """A client shows its user the chat whose newest segment is *session_id*: keep, for the idle settle, the newest activity they can have seen in it (``AUTO_SETTLE_SEEN_PREFIX``), and that its failed turns so far were seen (``AUTO_SETTLE_FAILED_PREFIX``). ``still_seen`` is asked between the reads and the writes: a user who has left by then may have left before the newest of it came. Blocking; writes only what is new."""
    chat = store.lineage.lineage(session_id) or (session_id,)
    shown = max((at for at in map(store.sessions.last_active, chat) if at is not None), default=None)
    key = AUTO_SETTLE_SEEN_PREFIX + session_id
    known = store.state_meta.get(key)
    new = shown is not None and (known is None or float(known) < shown)
    marks = [AUTO_SETTLE_FAILED_PREFIX + sid for sid in dict.fromkeys([*chat, *store.bindings.conversation_ids(session_id)])]
    failures = [(mark, at) for mark in marks if (at := store.state_meta.get(mark))]
    if not (new or failures) or not still_seen():
        return
    if new:
        store.state_meta.set(key, str(shown))
    for mark, at in failures:
        store.state_meta.replace(mark, at, "")  # a turn that failed since this was read keeps its mark


def run_auto_settle(store, idle_days: Optional[float], *, now: Optional[float] = None) -> dict[str, Any]:
    """Settle the chats left idle for ``idle_days``; ``0`` is off, and None (``auto_settle_days`` of a config that could not be read) leaves the chats and the start as they are. Never raises.

    Only activity after the sweep was switched on counts, so switching it on settles nothing. That start is the ``AUTO_SETTLE_SINCE_KEY`` state key: a period change keeps it, and it is cleared while off so the next switch-on starts afresh. The store's owner looks at the switch on every tick (``auto_settle_due(between_sweeps=True)``), so the start holds under the config version it was last seen on under (``AUTO_SETTLE_CONFIG_KEY``): a rewrite this process saw the sweep on at both ends of (a period change, any other setting saved) carries it over, and a config rewritten while no owner looked may have been off and on again in between, so that starts afresh. Candidates are the rows the sidebar lists as active chats; ``auto_settle_lineage`` decides each one inside its own write, so a chat that changed after this read is left alone.
    """
    result: dict[str, Any] = {"settled": 0}
    if idle_days is None:
        return result
    try:
        now = time.time() if now is None else now
        try:
            since = float(store.state_meta.get(AUTO_SETTLE_SINCE_KEY) or 0.0)
        except ValueError:
            since = 0.0  # corrupt meta; start afresh
        home = os.path.realpath(store.scope.profile_dir)
        seen = _auto_settle_seen.get(home)
        if idle_days <= 0:
            if since:
                store.state_meta.set(AUTO_SETTLE_SINCE_KEY, "")
            _auto_settle_seen[home] = _SWEPT_OFF
            return result
        version = _config_version(store.scope.profile_dir)
        held_under = store.state_meta.get(AUTO_SETTLE_CONFIG_KEY)
        if since and held_under != version:
            if seen and held_under == seen:
                store.state_meta.set(AUTO_SETTLE_CONFIG_KEY, version)
            else:
                logger.info("state.db auto-settle: the config was rewritten while nobody watched the switch; starting afresh")
                since = 0.0
        _auto_settle_seen[home] = version
        if not since:
            # A clock running behind would date the start before chats that are already here: start after the newest.
            newest = store.sessions.list_sessions(
                SessionQuery(order=SessionOrder.LAST_ACTIVE, include_archived=True, include_hidden=True),
                SessionWindow(limit=1), compact_rows=True)
            since = max([now, *(entry.last_active for entry in newest if entry.last_active is not None)])
            store.state_meta.set(AUTO_SETTLE_SINCE_KEY, str(since))
            store.state_meta.set(AUTO_SETTLE_CONFIG_KEY, version)
            return result
        period = float(idle_days) * 86400.0
        idle_before = now - period
        # Startup-watchdog lease, as for the archive sweep: the listing read is I/O-bound.
        report_startup_progress(900.0, phase="state_db_auto_settle")
        # Drafts and the rows the sidebar does not file as chats are left out here, as is anything unread.
        query = SessionQuery(order=SessionOrder.LAST_ACTIVE, settled="exclude", min_message_count=1,
                             exclude_sources=_NEVER_SETTLED_SOURCES)
        idle = [entry for entry in store.sessions.list_sessions(query, SessionWindow(limit=None), compact_rows=True)
                if not entry.unread and entry.last_active is not None and since < entry.last_active <= idle_before]
        busy: frozenset[str] = frozenset()
        if idle:
            # A background terminal process leaves no row in the store: the registry that runs them, and the profile's
            # checkpoint of what other interpreters left running, name the chats to keep. Unreadable: settle nothing.
            from terminal_backends.process_registry import process_registry
            busy = process_registry.busy_conversation_ids(store.scope.profile_dir)
        for entry in idle:
            if store.maintenance.auto_settle_lineage(
                    entry.session.session_id, active_after=since, idle_before=idle_before, period=period, busy=busy):
                result["settled"] += 1
        if result["settled"]:
            logger.info("state.db auto-settle: settled %d chat(s) idle >= %s days", result["settled"], idle_days)
    except Exception as exc:  # health: allow BLE001 -- the automatic settle never raises; the error rides in the result
        logger.warning("state.db auto-settle failed: %s", exc)
        result["error"] = str(exc)
    return result


def _seconds_since(now: float, raw) -> Optional[float]:
    """Age of a state key timestamp; None when unset or corrupt (= no prior run)."""
    try:
        return now - float(raw) if raw else None
    except (TypeError, ValueError):
        return None


def run_auto_prune_and_vacuum(
    store, admin: StoreAdmin | AdminUnsupported | None, *, store_home, media_root: str, retention_days: int = 90, min_interval_hours: int = 24, vacuum: bool = True,
    sessions_dir: Optional[Path] = None, min_vacuum_interval_days: int = 30,
    min_vacuum_freelist_ratio: float = AUTO_VACUUM_MIN_FREELIST_RATIO,
) -> dict[str, Any]:
    """Idempotent startup auto-maintenance (never raises): prune inactive sessions, reap stale open state-owned rows, optional VACUUM.

    Only a completed regular prune stamps ``last_auto_prune`` to start the ``min_interval_hours`` throttle. Stale-open reconciliation: cron, kanban, subagent and one-shot CLI rows never set ``ended_at`` when their process dies and prune only deletes ended rows, so after pruning, open rows from ``AUTO_PRUNE_STALE_OPEN_SOURCES`` older than ``retention_days`` are closed (``startup_orphan_reap``); they stay resumable and age from their close. Untitled, message-less open rows of the fire-driven subset ``STALE_OPEN_EMPTY_SOURCES`` hold nothing to resume, so they are deleted outright once ``STALE_OPEN_EMPTY_MIN_AGE`` old and equally idle (``reaped_open_empty``) instead of waiting out the sweep. Transcript files of pruned sessions under *sessions_dir* are removed in the same sweep. Messaging and UI sources are never touched here.

    *admin* is the store's physical admin handle, or ``AdminUnsupported`` (or None) when the backend has none. With it, the pass holds the auto-maintenance lock (held elsewhere: skipped) and may VACUUM: only when rows were freed, ``min_vacuum_interval_days`` passed since ``last_vacuum``, no other holder blocks it and the freelist ratio is above ``min_vacuum_freelist_ratio``. Without it, the lock and VACUUM steps are skipped. Returns ``{"skipped", "pruned", "reaped_open_empty", "closed", "vacuumed"}`` plus ``"freelist_ratio"`` when a VACUUM was considered, ``"vacuum_skipped_holders"`` when holders blocked it and ``"error"`` on failure.
    """
    result: dict[str, Any] = {"skipped": False, "pruned": 0, "reaped_open_empty": 0, "closed": 0, "vacuumed": False}
    if retention_days is None or retention_days < 0:
        # A negative retention would build a future cutoff and match every ended
        # session; auto_prune=false is the disable switch, not a negative bound.
        logger.warning(
            "state.db auto-maintenance skipped: sessions.retention_days=%r is outside the allowed "
            "range (a whole number of days >= 0); set sessions.auto_prune: false to disable pruning",
            retention_days)
        result["skipped"] = True
        return result
    if isinstance(admin, AdminUnsupported):
        admin = None
    maintenance_lock = None
    if admin is not None:
        maintenance_lock = admin.try_acquire_auto_maintenance_lock()
        if maintenance_lock is None:
            result["skipped"] = True
            return result
    try:
        now = time.time()
        since_prune = _seconds_since(now, store.state_meta.get("last_auto_prune"))
        if since_prune is not None and since_prune < min_interval_hours * 3600:
            result["skipped"] = True
            return result
        # Prune first: orphans closed below get a full retention window.
        # Startup-watchdog leases: each long step is I/O-bound (near-zero CPU), which the
        # watchdog's CPU fallback misreads as a parked deadlock; the lease is renewed per step.
        report_startup_progress(900.0, phase="state_db_auto_prune")
        try:
            outcome = prune_with_cleanup(store, store_home, sessions_dir, older_than_days=retention_days,
                                         exclude_active_write_guards=True, media_root=media_root)
        except Exception as exc:
            result["pruned"] = len(getattr(exc, "committed_ids", ()))
            raise
        result["pruned"] = pruned = outcome.count
        # Stale open-empty reconciliation before the orphan sweep: an empty row of a fire-driven
        # source holds nothing to resume, so it is deleted outright (past STALE_OPEN_EMPTY_MIN_AGE,
        # under the write guards) instead of waiting out the sweep's retention-day window while its
        # open row keeps weighing on every live-session iteration. Isolated like the VACUUM step:
        # a failing reap must not starve the sweep or the throttle stamp below it.
        report_startup_progress(900.0, phase="state_db_auto_open_empty_reap")
        try:
            reaped = store.maintenance.prune_stale_open_empty_sessions(media_root=media_root)
        except Exception as exc:  # health: allow BLE001 -- a failing reap never blocks the sweep
            reaped = getattr(exc, "committed_ids", ())
            logger.warning("state.db stale open-empty reap failed: %s", exc)
        if reaped:
            logger.info("state.db auto-maintenance: deleted %d stale open empty session(s)", len(reaped))
            try:
                _finish_prune(store, store_home, sessions_dir, reaped)
            except Exception as exc:  # health: allow BLE001 -- cleanup must not block the orphan sweep
                logger.warning("state.db stale open-empty reap failed: %s", exc)
        result["reaped_open_empty"] = reaped_count = len(reaped)
        report_startup_progress(900.0, phase="state_db_auto_sweep")
        closed = store.maintenance.sweep_orphaned_sessions(
            max_idle_seconds=float(retention_days) * 86400.0,
            sources=AUTO_PRUNE_STALE_OPEN_SOURCES, exclude_pinned=True,
            respect_gateway_heartbeats=False,  # state-owned lifecycles, not gateway heartbeats
        )
        result["closed"] = len(closed)
        # VACUUM only if rows were freed, the time throttle passed AND the
        # freelist ratio passed: it holds an exclusive lock for a full rewrite.
        since_vacuum = _seconds_since(now, store.state_meta.get("last_vacuum"))
        vacuum_due = since_vacuum is None or since_vacuum >= min_vacuum_interval_days * 86400
        if admin is not None and vacuum and pruned + reaped_count > 0 and vacuum_due:
            result["freelist_ratio"] = ratio = admin.freelist_ratio()
            # VACUUM retires the store generation another writer still holds, which every agent
            # then refuses turns in: automatic maintenance only ever SKIPS while a holder exists.
            holders = admin.vacuum_blockers()
            if holders:
                result["vacuum_skipped_holders"] = len(holders)
                logger.debug(
                    "state.db auto-maintenance: skipping VACUUM, %d other process(es) hold the "
                    "store or a WAL sidecar (%s)",
                    len(holders), ", ".join(f"{pid}:{target}" for pid, target in holders[:3]))
            elif ratio is None or ratio > min_vacuum_freelist_ratio:
                try:
                    # VACUUM rewrites every page with ~zero CPU: renew the lease here so
                    # a multi-minute rewrite on a large store never outlives the clamp.
                    report_startup_progress(900.0, phase="state_db_auto_vacuum")
                    admin.vacuum()
                    result["vacuumed"] = True
                    store.state_meta.set("last_vacuum", str(now))
                except Exception as exc:  # health: allow BLE001 -- a failed VACUUM leaves the prune result standing
                    logger.warning("state.db VACUUM failed: %s", exc)
            else:
                logger.debug("state.db auto-maintenance: skipping VACUUM, only "
                             "%.1f%% of pages reclaimable (threshold %.0f%%)",
                             ratio * 100.0, min_vacuum_freelist_ratio * 100.0)
        # Throttle completed passes, including empty ones, but not a deferred batch or cleanup.
        if not outcome.incomplete:
            store.state_meta.set("last_auto_prune", str(now))
        if closed or pruned > 0 or reaped_count > 0:
            logger.info("state.db auto-maintenance: closed %d stale open session(s), "
                        "pruned %d session(s) inactive for %d days%s",
                        len(closed), pruned, retention_days, " + VACUUM" if result["vacuumed"] else "")
    except Exception as exc:  # health: allow BLE001 -- maintenance never blocks startup; the error rides in the result
        # Maintenance must never block startup.
        logger.warning("state.db auto-maintenance failed: %s", exc)
        result["error"] = str(exc)
    finally:
        if maintenance_lock is not None:
            admin.release_auto_maintenance_lock(maintenance_lock)
    return result
