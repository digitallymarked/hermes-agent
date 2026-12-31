"""The signed link from a ``hermes chat -q`` run to the chat whose turn launched it (``agent.turn_launch``): who gets one,
and that nothing but this gateway's own signature makes one."""
import json
import os
import subprocess
import sys

import pytest

from agent.turn_launch import (
    TURN_LAUNCH_ENV, Launch, admit_launch, current_launch, launch_field, launch_scope, sign, stamp_launch, verified)
from tests.gateway.test_finite_unattended_wire_grant import _native, _rpc
from tests.gateway.test_session_follow_profile_config import _owner

CHAT = Launch("chat", "/homes/default")


def test_only_the_own_untouched_signature_proves_a_launch():
    stamp = sign(CHAT)
    body, _, signature = stamp.partition(".")
    other = sign(Launch("other", "/homes/coach")).partition(".")[0]
    assert verified(stamp) == CHAT
    for forged in (None, 7, "", "chat", ".", body, f"{other}.{signature}", f"{body}.{signature[:-1]}0x", f"{stamp}é",
                   f"{body}.", "x" * 9000):
        assert verified(forged) is None, forged


def test_a_stamp_of_an_earlier_gateway_is_stale(monkeypatch):
    stamp = sign(CHAT)
    monkeypatch.setattr("agent.turn_launch._key", b"the next gateway's")
    assert verified(stamp) is None


def test_a_link_needs_a_finite_run():
    stamp = sign(CHAT)
    assert admit_launch({"finite": True, "launched_from": stamp}) == {
        "launched_from_v1": {"session_id": "chat", "home": "/homes/default"}}
    assert admit_launch({"launched_from": stamp}) == admit_launch({"finite": True}) == {}
    assert admit_launch({"finite": True, "launched_from": "chat"}) == {}


def test_a_nested_run_belongs_to_the_first_chat(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    env = {"HERMES_SESSION_ID": "helper"}
    stamp_launch(env)
    assert verified(env[TURN_LAUNCH_ENV]) == Launch("helper", str(tmp_path))
    with launch_scope({"session_id": "chat", "home": "/homes/default"}):
        assert current_launch() == CHAT
        stamp_launch(env)
        with launch_scope(None):
            assert current_launch() is None
    assert verified(env[TURN_LAUNCH_ENV]) == CHAT


def test_a_command_of_no_conversation_passes_no_stamp_on():
    env = {TURN_LAUNCH_ENV: sign(CHAT)}
    stamp_launch(env)
    assert TURN_LAUNCH_ENV not in env


@pytest.mark.platforms("posix")
def test_a_turns_command_carries_the_stamp_and_the_shell_does_not_keep_it(monkeypatch, tmp_path):
    from gateway.session_context import scoped_current_session_id
    from terminal_backends.local import LocalEnvironment
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setenv(TURN_LAUNCH_ENV, "a stale one of the gateway's own launcher")
    env = LocalEnvironment(cwd=str(tmp_path))
    try:
        seen = []
        for chat in ("first", "second"):
            with scoped_current_session_id(chat):
                seen.append(verified(env.execute(f"echo ${TURN_LAUNCH_ENV}")["output"].strip()))
        assert seen == [Launch("first", str(tmp_path)), Launch("second", str(tmp_path))]
    finally:
        env.cleanup()


@pytest.mark.platforms("posix")
def test_a_persons_own_shell_has_nothing_to_hand_over():
    probe = "from agent.turn_launch import launch_field; print(launch_field())"
    clean = {name: value for name, value in os.environ.items() if name != TURN_LAUNCH_ENV}
    out = subprocess.run([sys.executable, "-c", probe], env=clean, capture_output=True, text=True, check=True, timeout=60)
    assert out.stdout.strip() == "{}" and launch_field() == {}


@pytest.mark.asyncio
@pytest.mark.platforms("posix")
@pytest.mark.usefixtures("authority_cwd_in_tmp")  # symbolic profile_id: a relative home
async def test_an_admitted_run_records_its_launch_on_what_it_starts(monkeypatch):
    from gateway import run
    from gateway.session_authority import admission_row
    from gateway.session_contract import SessionRef
    from gateway.session_finite import execute_finite_admission
    from hermes_constants import get_hermes_home
    from terminal_backends.process_registry import ProcessRegistry
    home = get_hermes_home()
    home.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(run, "_hermes_home", home)
    (home / "config.yaml").write_text(json.dumps(
        {"model": {"provider": "custom", "default": "m", "base_url": "http://127.0.0.1:1/v1"}}))
    store, _runner, authority, dashboard = _owner(home)
    monkeypatch.setattr(authority, "_schedule", lambda ref: None)
    cli, registry, started = _native(authority, "me"), ProcessRegistry(), {}

    async def execute(_authority, _ref, row):
        started[row["request_id"]] = registry.spawn_local("exec sleep 60")

    monkeypatch.setattr("gateway.session_ingress.execute_admission", execute)
    try:
        created = await _rpc(cli, "session.create", request_id="s", source="tool", cwd=str(home), toolsets=[])
        sid = created["result"]["session_id"]
        runs = {"linked": {"launched_from": sign(CHAT)}, "person": {}, "forged": {"launched_from": "chat"}}
        for request_id, more in runs.items():
            accepted = await _rpc(cli, "prompt.submit", session_id=sid, input_id=request_id, text="serve", finite=True, **more)
            assert accepted["result"]["status"] == "queued", accepted
        refused = await _rpc(cli, "prompt.submit", session_id=sid, input_id="raw", text="serve", finite=True,
                             launched_from_v1={"session_id": "chat", "home": "/homes/default"})
        assert "error" in refused, "a client cannot write the committed link itself"
        for record in authority.persistence.admissions.list(session_id=sid):
            await execute_finite_admission(authority, SessionRef(authority.profile_id, sid), admission_row(record))
        assert {name: (p.launched_from_id, p.launched_from_home) for name, p in started.items()} == {
            "linked": ("chat", "/homes/default"), "person": ("", ""), "forged": ("", "")}
    finally:
        registry.kill_all(source="test")
        await cli.close()
        await dashboard.close()
        store.close_all_db_handles()
