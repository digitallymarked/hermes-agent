"""Housekeeping chores that read a profile's home, config or credentials run under the OWNING
profile's runtime scope on a multiplexed gateway.

The housekeeping thread has no turn on the stack, so nothing bound a profile for it: under
``gateway.multiplex_profiles`` credential-reading chores resolved Nous credentials through the
fail-closed reader and logged ``no profile secret scope on a multiplexed call`` on every hourly
tick, while the launch profile's home/credentials leaked into every served profile's chore. The
MCP config reconciler already iterated the served profiles under ``_profile_runtime_scope``; the
curator tick now rides the same iteration.
"""

import json
import logging
from pathlib import Path
from types import SimpleNamespace

import pytest

import gateway.run as gateway_run
from persistence_assembly import open_persistence, profile_scope, store_location
from tests.fixtures.storage_read import session_row
from tests.fixtures.storage_seed import seed_session


class _Ticks:
    """Stop event that lets the housekeeping loop run exactly ``n`` ticks with no sleeping."""

    def __init__(self, n: int):
        self.n, self.left = 0, n

    def is_set(self):
        return self.n >= self.left

    def wait(self, timeout=None):
        self.n += 1
        return True


def _profile(home: Path, base_url: str) -> None:
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.yaml").write_text("model:\n  provider: nous\n", encoding="utf-8")
    (home / ".env").write_text(f"NOUS_INFERENCE_BASE_URL={base_url}\n", encoding="utf-8")
    (home / "auth.json").write_text(json.dumps({"version": 1, "providers": {"nous": {
        "access_token": "x.y.z", "refresh_token": "r", "expires_at": 0,
        "portal_base_url": "https://portal.nousresearch.com", "client_id": "c"}}}), encoding="utf-8")


@pytest.fixture
def two_homes(tmp_path, monkeypatch):
    """Launch home A (= multiplex ``default``) and served named profile B under ``A/profiles/b``."""
    fake_home = tmp_path / "home"
    a = fake_home / ".hermes"
    b = a / "profiles" / "b"
    _profile(a, "https://a.example/v1")
    _profile(b, "https://b.example/v1")
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))
    monkeypatch.setenv("HERMES_HOME", str(a))
    monkeypatch.delenv("NOUS_INFERENCE_BASE_URL", raising=False)
    # The store the current scope resolves must stay INSIDE the sandbox: a resolution that escaped
    # to the real home would have these tests writing the live store.
    resolved = store_location(profile_scope())
    assert resolved.is_relative_to(tmp_path), f"unpinned store escaped the sandbox: {resolved}"
    return a, b


def _record_credential_chores(monkeypatch):
    """Replace the credential-reading chores with recorders of (home, Nous override) they see."""
    from agent import curator
    from hermes_cli.auth_nous import _nous_inference_env_override
    from hermes_constants import get_hermes_home

    seen: dict = {"curator": []}

    def _rec(key):
        return lambda *a, **k: seen[key].append((get_hermes_home().name, _nous_inference_env_override()))

    monkeypatch.setattr(curator, "maybe_run_curator", _rec("curator"))
    return seen


def _run_60_ticks(runner):
    gateway_run._start_gateway_housekeeping(_Ticks(60), interval=0, runner=runner)


def test_multiplexed_credential_chores_run_once_per_profile_in_its_own_scope(two_homes, monkeypatch, caplog):
    """Under multiplex every credential-reading chore visits each served profile inside ITS scope:
    A's tick reads A's override, B's reads B's (B never sees A's), and no fail-closed credential
    read fires the ``no profile secret scope`` warning. The ambient home is untouched afterwards."""
    from agent.secret_scope import set_multiplex_active
    from hermes_constants import get_hermes_home

    a, b = two_homes
    seen = _record_credential_chores(monkeypatch)
    set_multiplex_active(True)
    try:
        with caplog.at_level(logging.WARNING):
            _run_60_ticks(SimpleNamespace(config=SimpleNamespace(multiplex_profiles=True)))
    finally:
        set_multiplex_active(False)

    expected = [(a.name, "https://a.example/v1"), (b.name, "https://b.example/v1")]
    assert seen == {"curator": expected}
    assert not [r for r in caplog.records if "no profile secret scope" in r.getMessage()]
    assert get_hermes_home() == a


def test_multiplexed_auto_archive_tick_sweeps_every_served_profile_store(two_homes, monkeypatch):
    """The auto-archive sweep reaches each served profile's OWN state.db.

    ``profile_scope()`` resolves through ``get_hermes_home()``, so an unscoped tick archived the
    launch profile's store only — and `hermes serve`/the dashboard defer to the gateway for
    every profile it owns, so a served secondary would have had no archiver at all.
    """
    import session_retention
    from agent.secret_scope import set_multiplex_active
    from persistence_assembly import store_location

    a, b = two_homes
    swept: list = []
    monkeypatch.setattr(
        session_retention, "run_auto_archive", lambda store, **kw: swept.append(store_location(store.scope)))
    monkeypatch.setattr(
        "hermes_cli.config.load_config",
        lambda *args, **kwargs: {"sessions": {"auto_archive": True, "min_interval_hours": 0}})

    set_multiplex_active(True)
    try:
        _run_60_ticks(SimpleNamespace(config=SimpleNamespace(multiplex_profiles=True)))
    finally:
        set_multiplex_active(False)

    assert swept == [a / "state.db", b / "state.db"]


def test_multiplexed_idle_settle_tick_sweeps_each_served_profile_by_its_own_period(two_homes):
    """The idle settle reaches each served profile's OWN state.db under its OWN ``sessions.auto_settle_days``:
    B's week has passed for its idle chat, while A's ``0`` (Never) leaves the same chat alone and forgets A's start.
    Real stores, real config files; only the chats' and the switch-on's timestamps are injected."""
    import time

    import session_retention
    from agent.secret_scope import set_multiplex_active
    from persistence.housekeeping.maintenance import AUTO_SETTLE_SINCE_KEY

    a, b = two_homes
    for home, days in ((a, 0), (b, 7)):
        (home / "config.yaml").write_text(f"model:\n  provider: nous\nsessions:\n  auto_settle_days: {days}\n", encoding="utf-8")
        with open_persistence(profile_scope(home=home)) as store:
            session_retention.run_auto_settle(store, 7, now=time.time() - 60 * 86400)
            _seed_idle_chat(store)

    set_multiplex_active(True)
    try:
        _run_60_ticks(SimpleNamespace(config=SimpleNamespace(multiplex_profiles=True)))
    finally:
        set_multiplex_active(False)

    state = {}
    for home in (a, b):
        with open_persistence(profile_scope(home=home)) as store:
            state[home.name] = (session_row(store, "chat")["settled_at"] is not None, bool(store.state_meta.get(AUTO_SETTLE_SINCE_KEY)))
    assert state == {a.name: (False, False), b.name: (True, True)}


def _save_settle_period(home: Path, days: int) -> None:
    """One save of the profile's ``config.yaml`` by hand, a second after the save before it."""
    import os

    path = home / "config.yaml"
    saved_at = path.stat().st_mtime_ns + 1_000_000_000
    path.write_text(f"model:\n  provider: nous\nsessions:\n  auto_settle_days: {days}\n", encoding="utf-8")
    os.utime(path, ns=(saved_at, saved_at))


def _seed_idle_chat(store) -> None:
    """One chat last active a month ago, with its user at it in the app then."""
    import time

    from persistence.housekeeping.maintenance import AUTO_SETTLE_SEEN_PREFIX
    from tests.fixtures.storage_seed import seed_messages

    seed_session(store, "chat", "desktop")
    seed_messages(store, "chat", {"role": "user", "content": "hello", "timestamp": time.time() - 30 * 86400})
    store.state_meta.set(AUTO_SETTLE_SEEN_PREFIX + "chat", str(time.time() - 30 * 86400 + 60))


def _week_old_sweep_with_an_idle_chat(home: Path) -> None:
    """``home`` settles after a week, switched on two months ago; its one chat went idle a month ago."""
    import time

    import session_retention

    _save_settle_period(home, 7)
    with open_persistence(profile_scope(home=home)) as store:
        session_retention.run_auto_settle(store, 7, now=time.time() - 60 * 86400)
        _seed_idle_chat(store)


def _hour_of_housekeeping(saves: dict) -> None:
    """Sixty ticks, the hourly sweep on the last; ``saves`` maps a tick to a config save made right after it."""
    from agent.secret_scope import set_multiplex_active

    ticks = _Ticks(60)
    tick = ticks.wait
    ticks.wait = lambda timeout=None: (saves.get(ticks.n + 1, lambda: None)(), tick(timeout))[1]
    set_multiplex_active(True)
    try:
        gateway_run._start_gateway_housekeeping(
            ticks, interval=0, runner=SimpleNamespace(config=SimpleNamespace(multiplex_profiles=True)))
    finally:
        set_multiplex_active(False)


def _chat_settled_and_sweep_on(home: Path) -> tuple[bool, bool]:
    from persistence.housekeeping.maintenance import AUTO_SETTLE_SINCE_KEY

    with open_persistence(profile_scope(home=home)) as store:
        return session_row(store, "chat")["settled_at"] is not None, bool(store.state_meta.get(AUTO_SETTLE_SINCE_KEY))


def test_idle_settle_switched_off_and_on_by_hand_between_two_hourly_sweeps_starts_afresh(two_homes):
    """Neither hourly sweep falls inside the minutes the idle settle was off, so only a look between them sees it:
    without one the old start stood, and the switch-on settled a chat that had gone idle long before it."""
    _a, b = two_homes
    _week_old_sweep_with_an_idle_chat(b)

    _hour_of_housekeeping({10: lambda: _save_settle_period(b, 0), 20: lambda: _save_settle_period(b, 7)})

    assert _chat_settled_and_sweep_on(b) == (False, True)


def test_idle_settle_period_changed_by_hand_between_two_hourly_sweeps_keeps_its_start(two_homes):
    """A rewrite seen with the idle settle on at both ends of one tick is a period change, not a switch-on:
    the shorter period measures from the original start and settles the chat."""
    _a, b = two_homes
    _week_old_sweep_with_an_idle_chat(b)

    _hour_of_housekeeping({10: lambda: _save_settle_period(b, 3)})

    assert _chat_settled_and_sweep_on(b) == (True, True)


def test_idle_settle_does_nothing_while_the_config_cannot_be_read(two_homes):
    """A config.yaml broken by an edit is served as the settings from before the edit, which say on. That is not
    the switch as it stands: neither the look on every tick nor the hourly sweep settles the chat or moves the start."""
    from persistence.housekeeping.maintenance import AUTO_SETTLE_SINCE_KEY

    def start(home):
        with open_persistence(profile_scope(home=home)) as store:
            return store.state_meta.get(AUTO_SETTLE_SINCE_KEY)

    _a, b = two_homes
    _week_old_sweep_with_an_idle_chat(b)
    recorded = start(b)

    _hour_of_housekeeping({10: lambda: (b / "config.yaml").write_text("sessions: [\n", encoding="utf-8")})

    assert (_chat_settled_and_sweep_on(b)[0], start(b)) == (False, recorded)


@pytest.mark.parametrize("rewritten, settled", [(True, False), (False, True)])
def test_idle_settle_start_outlives_a_restart_only_under_the_config_it_was_recorded_under(
        two_homes, monkeypatch, rewritten, settled):
    """While no gateway ran nobody looked at the switch: a config rewritten meanwhile may have been off and on
    again, so the next sweep starts afresh. An untouched config keeps the start across the restart."""
    import session_retention

    _a, b = two_homes
    _week_old_sweep_with_an_idle_chat(b)
    # What a process has seen of the switch ends with it; the next one has the store and the config alone.
    monkeypatch.setattr(session_retention, "_auto_settle_seen", {})
    if rewritten:
        _save_settle_period(b, 7)

    _hour_of_housekeeping({})

    assert _chat_settled_and_sweep_on(b) == (settled, True)


def test_multiplexed_maintenance_tick_prunes_every_served_profile_store(two_homes, monkeypatch):
    """Prune/VACUUM reaches each served profile's OWN state.db, under its OWN ``sessions:`` config.

    Prune and VACUUM ran once in the gateway constructor against a handle pinned to the launch
    home, so a multiplexed secondary's store was never pruned or vacuumed by anybody — it grew
    without bound while the launch profile's ``retention_days`` decided whether it happened at all.
    Real stores, real config files: nothing here is patched.
    """
    from agent.secret_scope import set_multiplex_active

    homes = two_homes
    for home in homes:
        (home / "config.yaml").write_text(
            "model:\n  provider: nous\n"
            "sessions:\n"
            "  auto_prune: true\n"
            "  retention_days: 0\n"
            "  min_interval_hours: 0\n"
            "  vacuum_after_prune: false\n",
            encoding="utf-8")
        with open_persistence(profile_scope(home=home)) as store:
            seed_session(store, "old", "cli", end_reason="done")

    set_multiplex_active(True)
    try:
        _run_60_ticks(SimpleNamespace(config=SimpleNamespace(multiplex_profiles=True)))
    finally:
        set_multiplex_active(False)

    for home in homes:
        with open_persistence(profile_scope(home=home)) as store:
            assert session_row(store, "old") is None, f"{home.name}'s store was never pruned"


def test_a_failing_profile_does_not_strand_the_profiles_after_it(two_homes, monkeypatch):
    """One served profile's broken store must not cost every profile after it its maintenance.

    ``_housekeeping_chore`` catches at the tick level only, so the launch store raising when it
    opens (reachable: ``_init_session_db`` tolerates a failed primary store and keeps
    running) ended the per-profile loop before B, on every tick. Serve defers each served
    profile's sweep to this loop, so B had no archiver at all.
    """
    import persistence_assembly
    import session_retention
    from agent.secret_scope import set_multiplex_active
    from hermes_constants import get_hermes_home

    a, b = two_homes
    swept: list = []
    real_open = persistence_assembly.open_persistence

    def _open(*args, **kwargs):
        if get_hermes_home() == a:
            raise OSError("launch store unavailable")
        return real_open(*args, **kwargs)

    monkeypatch.setattr(persistence_assembly, "open_persistence", _open)
    monkeypatch.setattr(
        session_retention, "run_auto_archive",
        lambda store, **kw: swept.append(persistence_assembly.store_location(store.scope)))
    monkeypatch.setattr(
        "hermes_cli.config.load_config",
        lambda *args, **kwargs: {"sessions": {"auto_archive": True, "min_interval_hours": 0}})

    set_multiplex_active(True)
    try:
        _run_60_ticks(SimpleNamespace(config=SimpleNamespace(multiplex_profiles=True)))
    finally:
        set_multiplex_active(False)

    assert swept == [b / "state.db"]
    assert get_hermes_home() == a


def test_profile_scope_setup_failure_restores_the_callers_home(two_homes, monkeypatch):
    """A profile scope whose secret hydration raises must not leave its home installed.

    The home override was set before hydration and only reset in the ``finally`` around the
    ``yield``, so a raising ``.env`` load left the housekeeping thread (or a turn's context)
    resolving ``get_hermes_home()`` to the failed profile for every later unscoped read.
    """
    from agent.secret_scope import current_secret_scope
    from hermes_constants import get_hermes_home

    a, b = two_homes
    scope_before = current_secret_scope()

    def _boom(home):
        raise OSError(f"cannot read {home}/.env")

    import hermes_cli.env_loader
    monkeypatch.setattr(hermes_cli.env_loader, "hydrate_profile_secret_sources", _boom)

    with pytest.raises(OSError):
        with gateway_run._profile_runtime_scope(b):
            pass

    assert get_hermes_home() == a
    assert current_secret_scope() == scope_before


def test_prune_unlinks_transcripts_under_the_configured_sessions_dir(two_homes, tmp_path):
    """``gateway.sessions_dir`` governs the LAUNCH profile's transcripts; others use their own home.

    Hardcoding ``<home>/sessions`` made the prune unlink under a directory nothing writes to, so an
    override left every pruned session's ``.json``/``.jsonl``/``request_dump_*`` orphaned forever.
    """
    from agent.secret_scope import set_multiplex_active

    a, b = two_homes
    override = tmp_path / "custom-transcripts"
    override.mkdir()
    for home, transcripts in ((a, override), (b, b / "sessions")):
        (home / "config.yaml").write_text(
            "model:\n  provider: nous\n"
            "sessions:\n"
            "  auto_prune: true\n"
            "  retention_days: 0\n"
            "  min_interval_hours: 0\n"
            "  vacuum_after_prune: false\n",
            encoding="utf-8")
        with open_persistence(profile_scope(home=home)) as store:
            seed_session(store, "old", "cli", end_reason="done")
        transcripts.mkdir(parents=True, exist_ok=True)
        (transcripts / "old.jsonl").write_text("{}\n", encoding="utf-8")

    set_multiplex_active(True)
    try:
        _run_60_ticks(SimpleNamespace(config=SimpleNamespace(
            multiplex_profiles=True, sessions_dir=override)))
    finally:
        set_multiplex_active(False)

    assert not (override / "old.jsonl").exists(), "launch profile's configured transcript survived"
    assert not (b / "sessions" / "old.jsonl").exists(), "profile b's transcript survived"


def test_single_profile_credential_chores_run_once_against_the_process_home(two_homes, monkeypatch):
    """Control: a single-profile gateway (multiplex off) still runs each chore exactly once against
    the process home — the named profile directory on disk is not visited."""
    a, _b = two_homes
    seen = _record_credential_chores(monkeypatch)

    _run_60_ticks(SimpleNamespace(config=SimpleNamespace(multiplex_profiles=False)))

    assert {k: [h for h, _ in v] for k, v in seen.items()} == {"curator": [a.name]}


def test_multiplexed_checkpoint_prune_tick_prunes_every_served_profile_store(two_homes, monkeypatch):
    """Each served store is pruned once over 60 ticks under its OWN ``checkpoints:`` config (#145267)."""
    from agent.checkpoints import maintenance
    from agent.secret_scope import set_multiplex_active

    a, b = two_homes
    for home, days in ((a, 7), (b, 3)):
        (home / "checkpoints").mkdir()
        (home / "config.yaml").write_text(
            f"checkpoints:\n  auto_prune: true\n  retention_days: {days}\n", encoding="utf-8")
    pruned: list = []
    monkeypatch.setattr(maintenance, "prune_checkpoints", lambda *, retention_days, checkpoint_base, **_: (
        pruned.append((checkpoint_base, retention_days)) or dict.fromkeys(("deleted_orphan", "deleted_stale"), 0)))

    set_multiplex_active(True)
    try:
        _run_60_ticks(SimpleNamespace(config=SimpleNamespace(multiplex_profiles=True)))
    finally:
        set_multiplex_active(False)

    assert pruned == [(a / "checkpoints", 7), (b / "checkpoints", 3)]


def test_multiplexed_plugin_update_check_visits_every_served_profiles_plugins(two_homes, monkeypatch):
    """The plugin update check runs once per served profile, against THAT profile's plugins dir
    and marker, under that profile's ``plugins:`` config. Unscoped it checked the launch home's
    plugins only, so B's plugins were never checked and B's ``plugins.auto_apply`` was ignored."""
    from agent.secret_scope import set_multiplex_active
    from hermes_cli import plugins_cadence

    a, b = two_homes
    (a / "config.yaml").write_text(
        "plugins:\n  auto_update_check_hours: 1\n  auto_apply: false\n", encoding="utf-8")
    (b / "config.yaml").write_text(
        "plugins:\n  auto_update_check_hours: 1\n  auto_apply: true\n", encoding="utf-8")
    checked: list = []

    def _run_checks(plugins_dir, *a_, **k_):
        checked.append((plugins_dir, plugins_cadence.auto_apply_enabled()))
        return []

    import hermes_cli.plugins_updates as updates
    monkeypatch.setattr(updates, "run_checks", _run_checks)

    set_multiplex_active(True)
    try:
        _run_60_ticks(SimpleNamespace(config=SimpleNamespace(multiplex_profiles=True)))
    finally:
        set_multiplex_active(False)

    assert checked == [(a / "plugins", False), (b / "plugins", True)]
    assert (a / "plugin-update-checks" / "last-run").exists()
    assert (b / "plugin-update-checks" / "last-run").exists()
