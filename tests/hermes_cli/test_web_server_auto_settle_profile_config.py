"""Invariant: a profile's OWN ``sessions.auto_settle_days`` governs its store's idle settle sweep.

Real stores and real ``config.yaml`` files; only the profile -> home mapping is redirected at temp dirs. The
chats' timestamps and the moment the sweep was switched on are injected, so the sweep under test runs on the
real clock without waiting.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import time
from pathlib import Path

import pytest

import session_retention
from hermes_cli import web_server_sessions as wss
from hermes_cli.config import DEFAULT_CONFIG
from hermes_cli.web_models import ConfigUpdate
from hermes_cli.web_routers.config_env import update_config
from persistence.housekeeping.maintenance import AUTO_SETTLE_SEEN_PREFIX, AUTO_SETTLE_SINCE_KEY
from persistence_assembly import open_persistence, profile_scope
from tests.fixtures.storage_read import session_row
from tests.fixtures.storage_seed import seed_messages, seed_session
from tests.waiting import async_wait_until

DAY = 86400.0


def _save_config(home: Path, text: str) -> None:
    """One save of the profile's ``config.yaml`` by hand, a second after the save before it."""
    home.mkdir(parents=True, exist_ok=True)
    path = home / "config.yaml"
    saved_at = path.stat().st_mtime_ns + 1_000_000_000 if path.exists() else None
    path.write_text(text, encoding="utf-8")
    if saved_at is not None:
        os.utime(path, ns=(saved_at, saved_at))


def _write_config(home: Path, *, auto_settle_days: int, timezone: str = "UTC") -> None:
    _save_config(home, f"timezone: {timezone}\nsessions:\n  auto_settle_days: {auto_settle_days}\n")


def _seed_idle_chat(home: Path) -> None:
    """One chat last active a month ago, with its user at it in the app then."""
    with open_persistence(profile_scope(home=home)) as store:
        seed_session(store, "chat", "desktop")
        seed_messages(store, "chat", {"role": "user", "content": "hello", "timestamp": time.time() - 30 * DAY})
        store.state_meta.set(AUTO_SETTLE_SEEN_PREFIX + "chat", str(time.time() - 30 * DAY + 60))


def _switched_on_two_months_ago(home: Path) -> None:
    """``home`` settles after a week, and its sweep recorded its start two months ago."""
    _write_config(home, auto_settle_days=7)
    with open_persistence(profile_scope(home=home)) as store:
        session_retention.run_auto_settle(store, 7, now=time.time() - 60 * DAY)


def _hourly_pass() -> None:
    """The serve ticker's hourly maintenance of its own profile."""
    wss._last_auto_archive_check.clear()
    wss._maybe_auto_archive_for_profile(None)


def _look() -> None:
    """The serve ticker's look at the switch between two hourly passes."""
    wss._maybe_auto_archive_for_profile(None, between_sweeps=True)


def _state(home: Path) -> tuple[bool, bool]:
    """Whether the profile's chat is settled, and whether its sweep is recorded as switched on."""
    with open_persistence(profile_scope(home=home)) as store:
        return (session_row(store, "chat") or {}).get("settled_at") is not None, bool(store.state_meta.get(AUTO_SETTLE_SINCE_KEY))


def _start(home: Path) -> str:
    """The moment the profile's sweep counts from, as its store records it."""
    with open_persistence(profile_scope(home=home)) as store:
        return store.state_meta.get(AUTO_SETTLE_SINCE_KEY)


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
    tick = _hourly_pass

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


def test_switching_it_off_and_on_in_settings_between_two_looks_starts_afresh(homes):
    home_a, _home_b = homes
    _switched_on_two_months_ago(home_a)
    _seed_idle_chat(home_a)

    # Both saves land inside one look of the ticker, so no look falls on the minute it was off.
    for days in (0, 7):
        asyncio.run(update_config(ConfigUpdate(config={"sessions": {"auto_settle_days": days}})))
    _look()
    _hourly_pass()

    assert _state(home_a) == (False, True)


def test_switching_it_off_in_settings_writes_nothing_to_a_store_a_gateway_owns(homes, monkeypatch):
    home_a, _home_b = homes
    _switched_on_two_months_ago(home_a)
    monkeypatch.setattr("hermes_cli.profiles._check_gateway_running", lambda _home: True)

    asyncio.run(update_config(ConfigUpdate(config={"sessions": {"auto_settle_days": 0}})))

    # CONTRACT: the gateway that owns the store clears the start at its own look; this process leaves it be,
    # at the save and at its own look after it.
    assert _state(home_a) == (False, True)
    _look()
    assert _state(home_a) == (False, True)


def test_switching_it_off_and_on_by_hand_between_two_hourly_passes_starts_afresh(homes):
    home_a, _home_b = homes
    _switched_on_two_months_ago(home_a)
    _seed_idle_chat(home_a)

    # Neither hourly pass falls on the minutes it was off: only the look between them sees it.
    for days in (0, 7):
        _write_config(home_a, auto_settle_days=days)
        _look()
    _hourly_pass()

    # CONTRACT: the chat was idle before this switch-on, so it stays.
    assert _state(home_a) == (False, True)


def test_saving_another_setting_between_two_hourly_passes_keeps_the_start(homes):
    home_a, _home_b = homes
    _switched_on_two_months_ago(home_a)
    _hourly_pass()
    _seed_idle_chat(home_a)

    _write_config(home_a, auto_settle_days=7, timezone="Europe/Berlin")
    _hourly_pass()

    # CONTRACT: the sweep was on before and after the save, so the period still counts from the first switch-on.
    assert _state(home_a) == (True, True)


def test_a_config_that_cannot_be_read_settles_nothing(homes):
    home_a, _home_b = homes
    _switched_on_two_months_ago(home_a)
    _hourly_pass()
    _seed_idle_chat(home_a)

    # The settings the loader still serves are the ones from before the edit: they say on.
    start = _start(home_a)
    _save_config(home_a, "sessions: [\n")

    # CONTRACT: unknown is not on. Neither the hourly pass nor the look settles the chat, or moves the start, on
    # the word of a file it cannot read.
    for owner_looks in (_hourly_pass, _look):
        owner_looks()
        assert (_state(home_a)[0], _start(home_a)) == (False, start)


def test_a_config_that_cannot_be_read_keeps_the_start(homes):
    home_a, _home_b = homes
    # Nothing of this profile's config was loaded before the edit, so the loader serves the defaults: off.
    _save_config(home_a, "sessions: [\n")
    with open_persistence(profile_scope(home=home_a)) as store:
        session_retention.run_auto_settle(store, 7, now=time.time() - 60 * DAY)
    start = _start(home_a)

    # CONTRACT: unknown is not off either: the start is not cleared.
    for owner_looks in (_hourly_pass, _look):
        owner_looks()
        assert _start(home_a) == start


def test_a_config_backend_that_is_down_does_not_end_the_ticker(homes, monkeypatch):
    home_a, _home_b = homes
    _switched_on_two_months_ago(home_a)
    start = _start(home_a)
    # Its refusal is a SystemExit: let through, the ticker's thread would hand it to the event loop.
    monkeypatch.setenv("HERMES_CONFIG_BACKEND", "unavailable")
    _hourly_pass()
    _look()
    monkeypatch.delenv("HERMES_CONFIG_BACKEND")

    assert _start(home_a) == start


@pytest.mark.asyncio
async def test_the_ticker_looks_at_the_switch_between_hourly_passes_and_runs_nothing_else_then(monkeypatch):
    ran: list = []
    monkeypatch.setattr(
        wss, "_maybe_auto_archive_for_profile",
        lambda profile, between_sweeps=False: ran.append("look" if between_sweeps else "hourly pass"))
    monkeypatch.setattr(wss, "_maybe_run_skill_maintenance", lambda started_at: ran.append("skill maintenance"))

    ticker = asyncio.create_task(wss._auto_archive_ticker_loop(interval_s=3600.0, initial_delay_s=0.0, look_s=0.01))
    try:
        await async_wait_until(lambda: ran.count("look") >= 3, what="three looks inside one hour")
    finally:
        ticker.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await ticker

    assert ran[:2] == ["hourly pass", "skill maintenance"]
    assert set(ran[2:]) == {"look"}


@pytest.mark.parametrize("value", [True, "soon", None, -1, float("nan")])
def test_only_a_positive_number_of_days_switches_it_on(value):
    assert session_retention.auto_settle_days({"sessions": {"auto_settle_days": value}}) == 0


def test_no_section_at_all_is_never():
    assert session_retention.auto_settle_days({}) == 0
