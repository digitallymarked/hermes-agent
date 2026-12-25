"""The idle settle keeps a chat while a background terminal process of it may still be running.

A process started with ``terminal(background=true)`` leaves no row in the profile's store. The registry that runs it
lives in the interpreter that started it, and a managed worker is a per-turn interpreter: once it has exited, the
profile's ``processes.json`` checkpoint is the only record of what it left running. Real stores, real checkpoint
files and real processes; only the chat's timestamps and the moment the sweep was switched on are injected.
"""

from __future__ import annotations

import json
import shlex
import subprocess
import sys
import textwrap
import time
from pathlib import Path

import pytest

from hermes_constants import get_hermes_home
from persistence.housekeeping.maintenance import AUTO_SETTLE_SEEN_PREFIX
from persistence_assembly import open_persistence, profile_scope
from session_retention import run_auto_settle
from terminal_backends.process_registry import ProcessRegistry
from tests.fixtures.child_env import hermes_child_env
from tests.fixtures.storage_read import session_row
from tests.fixtures.storage_seed import seed_messages, seed_session
from tests.waiting import wait_until

ROOT = Path(__file__).resolve().parents[1]
DAY = 86400.0


@pytest.fixture
def store():
    """The profile's store: its sweep was switched on two months ago, and its one chat went idle a month ago, with
    its user at it in the app."""
    with open_persistence(profile_scope()) as store:
        run_auto_settle(store, 7, now=time.time() - 60 * DAY)
        seed_session(store, "chat", "desktop")
        seed_messages(store, "chat", {"role": "user", "content": "hello", "timestamp": time.time() - 30 * DAY})
        store.state_meta.set(AUTO_SETTLE_SEEN_PREFIX + "chat", str(time.time() - 30 * DAY + 60))
        yield store


def _checkpoint(text: str) -> None:
    (get_hermes_home() / "processes.json").write_text(text, encoding="utf-8")


def _left_running(**process) -> str:
    """The checkpoint of one process another interpreter of the profile started under the chat."""
    return json.dumps([{"session_id": "proc_left", "command": "serve", "task_id": "chat", "owner_task_id": "chat",
                        "session_key": "agent:main:local:dm:chat", "parent_session_id": "chat", **process}])


@pytest.mark.platforms("posix")
def test_a_process_a_worker_left_running_keeps_its_chat_until_it_ends(store, tmp_path):
    home, done = get_hermes_home(), tmp_path / "done"
    env = hermes_child_env(lambda name: name not in ("HERMES_HOME", "PYTHONPATH"), HERMES_HOME=str(home), PYTHONPATH=str(ROOT))
    # The worker marks itself registered, starts under the chat a process that runs until ``done`` exists, and exits.
    worker = textwrap.dedent(f"""
        import os
        from agent import runtime_session_store
        runtime_session_store._worker_process = True
        from terminal_backends.process_registry import process_registry
        process_registry.spawn_local({f'while [ ! -e {shlex.quote(str(done))} ]; do sleep 0.2; done'!r}, cwd={str(home)!r},
                                     task_id="chat", owner_task_id="chat", session_key="agent:main:local:dm:chat")
        os._exit(0)
    """)
    subprocess.run([sys.executable, "-c", worker], env=env, cwd=ROOT, capture_output=True, timeout=60, check=True)

    try:
        assert run_auto_settle(store, 7) == {"settled": 0}
    finally:
        done.touch()
    # CONTRACT: the same chat qualifies once the process has ended.
    wait_until(lambda: run_auto_settle(store, 7) == {"settled": 1}, what="the chat to settle once its process ended")


def test_a_checkpointed_process_keeps_its_chat_while_its_pid_is_alive(store):
    process = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"], stdin=subprocess.DEVNULL)
    try:
        _checkpoint(_left_running(pid=process.pid, pid_scope="host",
                                  host_start_time=ProcessRegistry._safe_host_start_time(process.pid)))

        assert run_auto_settle(store, 7) == {"settled": 0}
    finally:
        process.kill()
        process.wait()
    # CONTRACT: an entry whose PID is gone is stale; it does not keep the chat for good.
    assert run_auto_settle(store, 7) == {"settled": 1}


@pytest.mark.parametrize("checkpoint", [_left_running(pid=4242, pid_scope="sandbox"), "{not a checkpoint"],
                         ids=["a sandbox PID", "an unreadable file"])
def test_a_checkpoint_that_cannot_be_told_from_here_settles_nothing(store, checkpoint):
    _checkpoint(checkpoint)

    assert run_auto_settle(store, 7)["settled"] == 0
    assert session_row(store, "chat")["settled_at"] is None
