"""Invariant: a profile's OWN ``sessions.auto_settle_days`` governs its store's idle settle sweep.

Real stores and real ``config.yaml`` files; only the profile -> home mapping is redirected at temp dirs. The
chats' timestamps and the moment the sweep was switched on are injected, so the sweep under test runs on the
real clock without waiting.
"""

from __future__ import annotations

import asyncio
import os
import time
from pathlib import Path

import pytest

import session_retention
from hermes_cli import web_server_sessions as wss
from hermes_cli.config import DEFAULT_CONFIG
from hermes_cli.web_models import ConfigUpdate
from hermes_cli.web_routers.config_env import update_config
from persistence.housekeeping.maintenance import AUTO_SETTLE_SINCE_KEY
from persistence_assembly import open_persistence, profile_scope
from tests.fixtures.storage_read import session_row
from tests.fixtures.storage_seed import seed_messages, seed_session

DAY = 86400.0


def _write_config(home: Path, *, auto_settle_days: int) -> None:
    """One save of the profile's ``config.yaml`` by hand, a second after the save before it."""
    home.mkdir(parents=True, exist_ok=True)
    path = home / "config.yaml"
    saved_at = path.stat().st_mtime_ns + 1_000_000_000 if path.exists() else None
    path.write_text(f"sessions:\n  auto_settle_days: {auto_settle_days}\n", encoding="utf-8")
    if saved_at is not None:
        os.utime(path, ns=(saved_at, saved_at))


def _seed_idle_chat(home: Path) -> None:
    """One chat last active a month ago."""
    with open_persistence(profile_scope(home=home)) as store:
        seed_session(store, "chat", "desktop")
        seed_messages(store, "chat", {"role": "user", "content": "hello", "timestamp": time.time() - 30 * DAY})


def _state(home: Path) -> tuple[bool, bool]:
    """Whether the profile's chat is settled, and whether its sweep is recorded as switched on."""
    with open_persistence(profile_scope(home=home)) as store:
        return (session_row(store, "chat") or {}).get("settled_at") is not None, bool(store.state_meta.get(AUTO_SETTLE_SINCE_KEY))


@pytest.fixture
def homes(tmp_path, monkeypatch):
    """Launch profile 'a' never settles; served profile 'b' settles after a week."""
    home_a, home_b = tmp_path / "a", tmp_path / "b"
    _write_config(home_a, auto_settle_days=0)
    _write_config(home_b, auto_settle_days=7)
    monkeypatch.setenv("HERMES_HOME", str(home_a))
    monkeypatch.setattr(
        wss, "_session_db_path_for_profile", lambda profile: (home_b if profile == "b" else home_a) / "state.db")
    monkeypatch.setattr(wss, "_last_auto_archive_check", {})
    return home_a, home_b


def test_never_is_the_default():
    assert DEFAULT_CONFIG["sessions"]["auto_settle_days"] == 0


def test_a_profile_without_a_store_gets_none_while_the_sweep_is_off(homes):
    home_a, _home_b = homes
    wss._maybe_auto_archive_for_profile(None)
    assert not (home_a / "state.db").exists()


def test_switching_it_on_in_one_profile_records_the_start_there_and_settles_nothing(homes):
    home_a, home_b = homes
    _seed_idle_chat(home_a)
    _seed_idle_chat(home_b)

    wss._maybe_auto_archive_for_profile("b")
    wss._maybe_auto_archive_for_profile(None)

    assert _state(home_b) == (False, True)
    assert _state(home_a) == (False, False)


def test_each_profile_is_swept_by_its_own_period(homes):
    home_a, home_b = homes
    for home in (home_a, home_b):
        with open_persistence(profile_scope(home=home)) as store:
            # Both stores carry a start from two months ago, as if each had once been switched on.
            session_retention.run_auto_settle(store, 7, now=time.time() - 60 * DAY)
        _seed_idle_chat(home)

    wss._maybe_auto_archive_for_profile("b")
    wss._maybe_auto_archive_for_profile(None)

    # CONTRACT: b's week has passed; a's own config says Never, which also forgets a's start.
    assert _state(home_b) == (True, True)
    assert _state(home_a) == (False, False)


def test_a_start_recorded_by_a_gateway_that_has_gone_is_forgotten_once_the_sweep_is_off(homes, monkeypatch):
    home_a, _home_b = homes
    gateway_runs = [False]
    monkeypatch.setattr("hermes_cli.profiles._check_gateway_running", lambda _home: gateway_runs[0])

    def tick():
        wss._last_auto_archive_check.clear()
        wss._maybe_auto_archive_for_profile(None)

    tick()  # Off, and this process owns the store.
    _write_config(home_a, auto_settle_days=7)
    gateway_runs[0] = True
    with open_persistence(profile_scope(home=home_a)) as store:
        # The gateway's own sweep, in its own process: only the store shows it.
        store.state_meta.set(AUTO_SETTLE_SINCE_KEY, str(time.time() - 60 * DAY))
    tick()
    _seed_idle_chat(home_a)

    _write_config(home_a, auto_settle_days=0)
    gateway_runs[0] = False
    tick()
    assert _state(home_a) == (False, False)

    _write_config(home_a, auto_settle_days=7)
    tick()
    tick()
    # CONTRACT: the chat was idle before this switch-on, so it stays.
    assert _state(home_a) == (False, True)


def test_switching_it_off_and_on_in_settings_between_two_sweeps_starts_afresh(homes):
    home_a, _home_b = homes
    _write_config(home_a, auto_settle_days=7)
    with open_persistence(profile_scope(home=home_a)) as store:
        session_retention.run_auto_settle(store, 7, now=time.time() - 60 * DAY)
    _seed_idle_chat(home_a)

    for days in (0, 7):
        asyncio.run(update_config(ConfigUpdate(config={"sessions": {"auto_settle_days": days}})))
    wss._maybe_auto_archive_for_profile(None)

    assert _state(home_a) == (False, True)


def test_switching_it_off_and_on_by_hand_between_two_sweeps_starts_afresh(homes):
    home_a, _home_b = homes
    _write_config(home_a, auto_settle_days=7)
    with open_persistence(profile_scope(home=home_a)) as store:
        session_retention.run_auto_settle(store, 7, now=time.time() - 60 * DAY)
    _seed_idle_chat(home_a)

    # No sweep falls between the two saves, so none sees it off.
    for days in (0, 7):
        _write_config(home_a, auto_settle_days=days)
    wss._maybe_auto_archive_for_profile(None)

    # CONTRACT: the chat was idle before this switch-on, so it stays.
    assert _state(home_a) == (False, True)


@pytest.mark.parametrize("value", [True, "soon", None, -1, float("nan")])
def test_only_a_positive_number_of_days_switches_it_on(value):
    assert session_retention.auto_settle_days({"auto_settle_days": value}) == 0
