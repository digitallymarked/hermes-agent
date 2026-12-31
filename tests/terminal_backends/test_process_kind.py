"""Process kinds on real processes: declared at the launch, kept by the checkpoint, turned from job to service on the
declared line only, and never inferred."""

import json
import shlex
import sys
import time

import pytest

from terminal_backends import process_registry as registry_module
from terminal_backends.process_registry import ProcessRegistry
from terminal_backends.process_kind import Declared, clean_address, clean_label, explicit_address, job_failed
from terminal_backends.process_registry_results import ended_with_kind

pytestmark = pytest.mark.platforms("posix")


def python(code: str) -> str:
    return f"exec {shlex.quote(sys.executable)} -u -c {shlex.quote(code)}"


def until(check, seconds=10.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.05)
    return False


@pytest.fixture()
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    return tmp_path


@pytest.fixture()
def registry(home):
    registry = ProcessRegistry()
    yield registry
    registry.kill_all(source="test")


def saved(home):
    return {entry["session_id"]: entry for entry in json.loads((home / "processes.json").read_text())}


def test_a_launch_is_what_it_declares_and_the_checkpoint_keeps_it(registry, home):
    job = registry.spawn_local(python("import time; time.sleep(60)"), declared=Declared("job"))
    service = registry.spawn_local(python("import time; time.sleep(60)"), declared=Declared("service"))
    silent = registry.spawn_local("exec sleep 60")

    assert [saved(home)[p.id]["kind"] for p in (job, service, silent)] == ["job", "service", "unknown"]
    assert {e["session_id"]: e["kind"] for e in registry.list_sessions()} == {
        job.id: "job", service.id: "service", silent.id: "unknown"}


def test_a_checkpoint_of_an_older_version_recovers_as_unknown(registry, home):
    process = registry.spawn_local("exec sleep 60", declared=Declared("service"))
    entry = saved(home)[process.id]
    for field in ("kind", "ready_pattern", "ready_at", "keep_running", "address", "profile_home"):
        del entry[field]
    (home / "processes.json").write_text(json.dumps([entry]))

    restarted = ProcessRegistry()
    assert restarted.recover_from_checkpoint() == 1
    assert restarted.get(process.id).kind == "unknown"


def test_keep_running_and_kind_survive_a_gateway_crash(registry, home):
    process = registry.spawn_local("exec sleep 60")
    registry.set_kind(process.id, "service", "http://localhost:4321")
    registry.set_keep_running(process.id, True)

    restarted = ProcessRegistry()
    restarted.recover_from_checkpoint()
    recovered = restarted.get(process.id)
    assert (recovered.kind, recovered.keep_running, recovered.address) == ("service", True, "http://localhost:4321")


def test_build_then_serve_is_a_job_until_its_ready_line(registry, home):
    process = registry.spawn_local(python(
        "import sys, time\n"
        "print('building Local', flush=True); time.sleep(0.6)\n"
        "sys.stdout.write('  \\x1b[1mLoc'); sys.stdout.flush(); time.sleep(0.4)\n"
        "print('al:\\x1b[0m http://localhost:4321/ ', flush=True); time.sleep(60)"), declared=Declared("job", "Local:"))
    assert until(lambda: "building" in process.output_buffer)
    assert process.kind == "job" and not process.ready_at

    assert until(lambda: saved(home)[process.id]["kind"] == "service")
    assert process.address == "http://localhost:4321/" and process.ready_at


@pytest.mark.parametrize("code, failed", [("raise SystemExit(3)", True), ("print('built')", True)])
def test_ending_before_ready_is_a_failure_whatever_the_exit_code(registry, code, failed):
    process = registry.spawn_local(python(code), declared=Declared("job", "Local:"))
    assert until(lambda: process.exited)
    assert process.kind == "job" and job_failed(process) is failed


def test_output_makes_a_service_only_of_a_job_that_declared_it(registry):
    talk = python("import time; print('Local: http://localhost:3000 listening on port 3000', flush=True); time.sleep(60)")
    job = registry.spawn_local(talk, declared=Declared("job"))
    silent = registry.spawn_local(talk)
    assert until(lambda: "listening" in job.output_buffer and "listening" in silent.output_buffer)
    assert (job.kind, silent.kind) == ("job", "unknown")
    assert (job.address, silent.address) == ("", "")


def test_a_job_that_vanished_with_the_gateway_leaves_one_lost_receipt(registry, home):
    job = registry.spawn_local("exec sleep 60", declared=Declared("job"))
    service = registry.spawn_local("exec sleep 60", declared=Declared("service"))
    kept = registry.spawn_local("exec sleep 60", declared=Declared("service"))
    registry.set_keep_running(kept.id, True)
    checkpoint = (home / "processes.json").read_text()
    # The next gateway finds the checkpoint of this one and none of its processes.
    for process in (job, service, kept):
        process.process.kill()
        process.process.wait()
    assert until(lambda: all(p.exited for p in (job, service, kept)))
    for receipt in (home / "logs" / "process-results").glob("*.json"):
        receipt.unlink()

    for _ in range(2):
        (home / "processes.json").write_text(checkpoint)
        assert ProcessRegistry().recover_from_checkpoint() == 0
        lost = {p.id: p for p in ended_with_kind(home)}
        assert set(lost) == {job.id, kept.id}
        assert lost[job.id].completion_reason == "lost" and job_failed(lost[job.id])


def test_a_receipt_wins_over_a_stale_checkpoint(registry, home):
    job = registry.spawn_local("exec sleep 60", declared=Declared("job"))
    checkpoint = (home / "processes.json").read_text()
    registry.kill_process(job.id)
    (home / "processes.json").write_text(checkpoint)
    ProcessRegistry().recover_from_checkpoint()
    assert [p.completion_reason for p in ended_with_kind(home)] == ["killed"]


def test_a_change_reaches_the_checkpoint_recovery_reads_first(home, monkeypatch):
    """A secondary profile's process: the launch profile's file is read first and must not hold the old kind."""
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override
    other = home / "profiles" / "coach"
    other.mkdir(parents=True)
    registry = ProcessRegistry()
    token = set_hermes_home_override(other)
    try:
        process = registry.spawn_local("exec sleep 60")
    finally:
        reset_hermes_home_override(token)
    registry._write_checkpoint()
    try:
        registry.set_kind(process.id, "service")
        assert saved(home)[process.id]["kind"] == saved(other)[process.id]["kind"] == "service"
    finally:
        registry.kill_all(source="test")


def test_only_a_url_that_is_written_down_is_an_address():
    assert explicit_address("  Local:   http://localhost:3000/ (ready)") == "http://localhost:3000/"
    assert explicit_address("listening on port 3000") == ""


# ── the tools ────────────────────────────────────────────────────────────────


@pytest.fixture()
def tools(home, monkeypatch):
    monkeypatch.setenv("TERMINAL_ENV", "local")
    from tools import process_manage_tool, terminal_tool

    def terminal(**args):
        return json.loads(terminal_tool._handle_terminal(args, task_id="kind-test"))

    def manage(**args):
        return json.loads(process_manage_tool._handle_process(args, task_id="kind-test"))
    yield terminal, manage
    registry_module.process_registry.kill_all("kind-test", source="test")


def test_terminal_declares_and_process_manage_corrects(tools):
    terminal, manage = tools
    service = terminal(command="exec sleep 60", background=True, kind="service", notify=True)
    assert service["kind"] == "service" and "kind_hint" not in service

    silent = terminal(command="exec sleep 60", background=True)
    assert "set_kind" in silent["kind_hint"]
    assert manage(action="set_kind", session_id=silent["session_id"], data="service http://localhost:9")["address"] == "http://localhost:9"
    assert manage(action="set_kind", session_id=silent["session_id"], data="daemon")["status"] == "error"

    serving = terminal(command="exec sleep 60", background=True, kind="service", ready="Local:")
    assert serving["kind"] == "job", "a ready line belongs to work that is not a service yet"
    assert "error" in terminal(command="exec sleep 60", background=True, kind="daemon")


@pytest.mark.parametrize("address, kept", [
    ("http://localhost:3000", True), (" https://a.example/x?y=1 ", True), ("localhost:5432", True), ("[::1]:80", True),
    ("javascript:alert(1)", False), ("file:///etc/passwd", False), ("http://me:secret@host/", False), ("http://", False),
    ("http://a b", False), ("http://host:99999999", False), ("http://good.example\\@evil.example", False),
    ("http://h\u0430st", False), ("http://h/" + "x" * 400, False), ("port 3000", False)])
def test_an_address_is_a_plain_web_url_or_a_host_and_port(address, kept):
    assert clean_address(address) == (address.strip() if kept else "")


def test_a_label_is_one_short_printable_line():
    assert clean_label("  Shop\n\tpreview\x1b\u202e ") == "Shop preview"
    assert len(clean_label("x" * 200)) == 60


def test_a_launch_names_its_service_and_is_told_what_is_missing(tools):
    terminal, manage = tools
    named = terminal(command="exec sleep 60", background=True, kind="service", label="Shop preview", address="http://localhost:9")
    assert not {"label_hint", "address_ignored"} & set(named)
    silent = terminal(command="exec sleep 60", background=True, kind="service", address="javascript:alert(1)")
    assert "set_kind" in silent["label_hint"] and silent["address_ignored"]
    said = manage(action="set_kind", session_id=silent["session_id"], data="service http://localhost:9 Client tunnel")
    assert (said["address"], said["label"]) == ("http://localhost:9", "Client tunnel")
    assert manage(action="set_kind", session_id=silent["session_id"], data="service Other tunnel")["label"] == "Other tunnel"


def test_kind_on_a_foreground_call_changes_nothing(tools):
    terminal, _ = tools
    assert terminal(command="echo hi", kind="job")["output"].strip() == "hi"
