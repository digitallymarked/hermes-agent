"""``subagent.roster``'s processes and the ``process.*`` verbs: whose chat a process is, what a settle stops, and what a
finished job tells the sidebar. Real processes, real stores of two profiles."""

import socket
import sys
import threading
import time
from pathlib import Path

import pytest

from persistence.conversation.sessions import SessionLineageKind
from terminal_backends.process_kind import Declared
from tests.fixtures.storage_seed import seed_messages, seed_session

pytestmark = pytest.mark.platforms("posix")

SERVICE, JOB = Declared("service"), Declared("job")


def until(check, seconds=10.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.05)
    return False


class Host:
    """One gateway process with a launch profile and ``coach``."""

    def __init__(self, server, registry, stores, homes):
        self.server, self.registry, self.stores, self.homes = server, registry, stores, homes

    def call(self, name, **params):
        answer = self.server.handle_request({"jsonrpc": "2.0", "id": 1, "method": name, "params": params})
        return answer.get("result") or answer["error"]

    def chat(self, session_id, project_id=None, profile="default", **fields):
        store = self.stores[profile]
        seed_session(store, session_id, fields.pop("source", "desktop"), title=fields.pop("title", session_id.title()), **fields)
        seed_messages(store, session_id, {"role": "user", "content": "hello"})
        if project_id:
            from tests.fixtures.storage_holder import raw_holder
            raw_holder(store)._execute_write(
                lambda conn: conn.execute("UPDATE sessions SET project_id=? WHERE id=?", (project_id, session_id)))
        return session_id

    def start(self, chat, declared=SERVICE, command="exec sleep 60", profile="default"):
        from hermes_constants import reset_hermes_home_override, set_hermes_home_override
        token = set_hermes_home_override(self.homes[profile])
        try:
            process = self.registry.spawn_local(command, session_key=f"key-{chat}", declared=declared)
        finally:
            reset_hermes_home_override(token)
        process.parent_session_id = chat
        return process

    def mark(self, chat, profile="default"):
        store = self.stores[profile]
        record = store.sessions.get(chat)
        return {"session_ids": [chat], "profile": profile, "last_active": store.sessions.last_active(chat),
                "message_count": record.message_count}

    def settle(self, *chats, settled=None, profile="default"):
        marks = [self.mark(chat, profile) for chat in chats] if settled is None else settled
        return self.call("process.settle", profile=profile, session_ids=list(chats), settled=marks)

    def counts(self, chat, **params):
        row = next((r for r in self.call("subagent.roster", **params)["sessions"] if r["session_id"] == chat), None)
        return row and {key: row[key] for key in ("background", "jobs", "services", "unknown", "follow_ups")}

    def finished(self, **params):
        return {row["event_id"]: row for row in self.call("subagent.roster", **params)["finished"]}


@pytest.fixture()
def host(tmp_path, monkeypatch):
    from agent import secret_scope
    from agent.subagents import registry as subagents
    from persistence_assembly import open_persistence, profile_scope
    from terminal_backends import process_registry as registry_module
    from tui_gateway import launch_profile_policy, process_roster, server

    launch, coach = tmp_path / "home", tmp_path / "home" / "profiles" / "coach"
    coach.mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(launch))
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setattr(secret_scope, "_MULTIPLEX_ACTIVE", False)
    monkeypatch.setattr(launch_profile_policy, "_snapshot", None)
    monkeypatch.setattr(server, "_hermes_home", launch)
    monkeypatch.setattr(server, "_served_profile_homes", set())
    monkeypatch.setattr(subagents, "_active_subagents", {})
    monkeypatch.setattr(subagents, "_active_subagents_lock", threading.RLock())
    monkeypatch.setattr(process_roster, "_MEMORY_TTL_S", 0.0)
    registry = registry_module.ProcessRegistry()
    monkeypatch.setattr(registry_module, "process_registry", registry)
    stores = {"default": open_persistence(profile_scope(home=launch)), "coach": open_persistence(profile_scope(home=coach))}
    monkeypatch.setattr(server, "_get_db", lambda: stores["default"])
    yield Host(server, registry, stores, {"default": launch, "coach": coach})
    registry.kill_all(source="test")
    for store in stores.values():
        store.close()


def project(name, *agents):
    from hermes_cli import projects_db
    with projects_db.connect_closing() as conn:
        return projects_db.create_project(conn, name=name, agents=agents or ["default"])


# ── whose process it is ──────────────────────────────────────────────────────


def test_a_subagents_process_is_the_delegating_chats(host):
    host.chat("chat")
    host.chat("helper", source="subagent", parent_session_id="chat", lineage_kind=SessionLineageKind.DELEGATE)
    host.chat("branch", parent_session_id="chat", lineage_kind=SessionLineageKind.BRANCH)
    host.start("helper")
    host.start("branch", JOB)

    assert host.counts("chat") == {"background": 1, "jobs": 0, "services": 1, "unknown": 0, "follow_ups": 0}
    assert host.counts("branch")["jobs"] == 1, "a branch is a chat of its own"
    listed = {p["session_id"]: p for p in host.call("subagent.roster")["processes"]}
    assert listed["chat"]["from_subagent"] and not listed["branch"]["from_subagent"]
    assert listed["chat"]["session_title"] == "Chat" and listed["chat"]["memory_bytes"] > 0


def test_a_profile_is_never_told_of_anothers_processes(host):
    host.chat("chat")
    host.chat("run", profile="coach")
    mine, theirs = host.start("chat"), host.start("run", profile="coach")

    assert [p["process_id"] for p in host.call("subagent.roster")["processes"]] == [mine.id]
    assert [p["process_id"] for p in host.call("subagent.roster", profile="coach")["processes"]] == [theirs.id]
    for verb, more in (("process.end", {}), ("process.update", {"kind": "job"})):
        assert host.call(verb, process_id=theirs.id, session_id="run", **more)["code"] == 4044
        assert host.call(verb, process_id=theirs.id, **more)["code"] == 4044
    assert not theirs.exited and theirs.kind == "service"


def test_a_process_whose_chat_is_gone_is_listed_without_one(host):
    process = host.start("deleted")
    (row,) = host.call("subagent.roster")["processes"]
    assert (row["process_id"], row["session_id"]) == (process.id, None)
    assert host.call("subagent.roster", profile="coach")["processes"] == []
    assert host.call("process.end", process_id=process.id)["stopped"] is True


def test_stopping_and_changing_a_process_needs_its_own_chat(host):
    host.chat("chat"), host.chat("other")
    process = host.start("chat", Declared())
    assert host.call("process.end", process_id=process.id, session_id="other")["code"] == 4044
    assert host.call("process.end", process_id=process.id)["code"] == 4044
    changed = host.call("process.update", process_id=process.id, session_id="chat", kind="service", keep_running=True)
    assert changed == {"process_id": process.id, "kind": "service", "keep_running": True}
    assert host.call("process.end", process_id=process.id, session_id="chat") == {
        "process_id": process.id, "stopped": True, "error": None}
    assert host.finished() == {}, "a stop the user asked for is no news"


# ── a separate run a chat launched ───────────────────────────────────────────


@pytest.fixture()
def run(host):
    """``coach``'s own ``hermes chat -q`` session, and what it starts when *launcher*'s turn launched it."""
    host.chat("run", profile="coach", source="tool", title="Private words of coach")

    def start(launcher=None, declared=SERVICE, command="exec sleep 60", home="default", **fields):
        process = host.start("run", declared, command, profile="coach")
        if launcher:
            process.launched_from_id, process.launched_from_home = launcher, str(host.homes[home])
        for name, value in fields.items():
            setattr(process, name, value)
        return process
    return start


def test_a_launched_runs_server_is_the_launching_chats_alone(host, run):
    host.chat("chat")
    linked, own = run("chat"), run()
    (row,) = host.call("subagent.roster")["processes"]
    assert (row["process_id"], row["session_id"], row["session_title"], row["helper"]) == (linked.id, "chat", "Chat", "coach")
    assert host.counts("chat")["services"] == 1
    assert "Private words" not in str(host.call("subagent.roster")), "nothing else of the other profile"

    (row,) = host.call("subagent.roster", profile="coach")["processes"]
    assert (row["process_id"], row["session_id"], row["helper"]) == (own.id, "run", None)

    for verb, more in (("process.end", {}), ("process.update", {"keep_running": True})):
        assert host.call(verb, process_id=own.id, session_id="chat", **more)["code"] == 4044
        assert host.call(verb, process_id=own.id, session_id="run", **more)["code"] == 4044
        assert host.call(verb, process_id=linked.id, session_id="run", profile="coach", **more)["code"] == 4044
    assert host.call("process.update", process_id=linked.id, session_id="chat", keep_running=True)["keep_running"] is True


def test_settling_the_launching_chat_stops_the_runs_server_and_no_unlinked_one(host, run):
    host.chat("chat")
    linked, own, kept, stale = run("chat"), run(), run("chat", keep_running=True), run("gone")
    result = host.settle("chat")
    assert {p["process_id"] for p in result["stopped"]} == {linked.id, kept.id} and result["kept"] == []
    assert not own.exited and not stale.exited
    listed = {p["process_id"]: p["session_id"] for p in host.call("subagent.roster", profile="coach")["processes"]}
    assert listed == {own.id: "run", stale.id: "run"}, "a link that leads nowhere leaves it with its own run"


def test_a_launched_runs_server_follows_the_launching_chats_project(host, run):
    bakery = project("Bakery")
    host.chat("menu", bakery), host.chat("photos", bakery)
    host.chat("worker", bakery, source="tool")  # a run is no chat anybody could settle
    process = run("menu")
    assert [(p["reason"], p["open_chats"]) for p in host.settle("menu")["kept"]] == [("project", 1)]
    last = host.settle("photos", settled=[host.mark("menu"), host.mark("photos")])
    assert [p["process_id"] for p in last["stopped"]] == [process.id]


def test_a_launch_link_follows_subagents_and_compression(host, run):
    host.chat("chat")
    host.chat("helper", source="subagent", parent_session_id="chat", lineage_kind=SessionLineageKind.DELEGATE)
    host.stores["default"].sessions.end("chat", "compression")
    host.chat("chat-2", parent_session_id="chat")
    processes = {run("helper").id, run("chat").id}
    rows = host.call("subagent.roster")["processes"]
    assert {r["process_id"] for r in rows} == processes and {r["session_id"] for r in rows} == {"chat-2"}


def test_a_launched_runs_own_steps_are_no_news_but_a_job_it_leaves_is(host, run):
    host.chat("chat")
    step, left = run("chat", JOB, "exit 3"), run("chat", JOB, "exit 3", persist_on_release=True)
    ended(step), ended(left)
    assert set(host.finished()) == {left.id} and host.finished()[left.id]["failed"]
    assert host.finished(profile="coach") == {}


def test_a_kept_server_of_a_run_is_said_to_be_gone_after_a_restart(host, run, monkeypatch):
    from terminal_backends import process_registry as registry_module
    host.chat("chat")
    kept = run("chat", keep_running=True, label="Shop preview")
    host.registry.kill_all(source="agent_close")
    host.registry.kill_all(kept.owner_task_id)
    assert not kept.exited, "the end of an agent is no reason to stop what the user keeps"
    host.registry.kill_all(source="gateway_shutdown")
    monkeypatch.setattr(registry_module, "process_registry", registry_module.ProcessRegistry())
    (row,) = host.finished().values()
    assert (row["reason"], row["label"]) == ("gateway_stopped", "Shop preview")
    assert host.finished(profile="coach") == {}


def test_a_row_names_the_process_and_where_it_answers(host):
    host.chat("chat")
    named = Declared("service", label="Shop\n preview\u202e", address="http://localhost:4000/")
    host.start("chat", named)
    building = host.start("chat", Declared("job", "Local:", address="http://localhost:4001"))
    rows = {r["process_id"]: r for r in host.call("subagent.roster")["processes"]}
    assert rows.pop(building.id)["address"] is None, "not up yet"
    (row,) = rows.values()
    assert (row["label"], row["address"]) == ("Shop preview", "http://localhost:4000/")


# ── settling ─────────────────────────────────────────────────────────────────


def test_settling_stops_the_chats_services_with_everything_under_them(host):
    host.chat("chat")
    host.chat("helper", source="subagent", parent_session_id="chat", lineage_kind=SessionLineageKind.DELEGATE)
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    # The shell stays the parent, as under `npm run dev`.
    server = host.start("chat", command=f"{sys.executable} -m http.server {port} --bind 127.0.0.1; true")
    helpers, silent, kept = host.start("helper"), host.start("chat", Declared()), host.start("chat")
    host.registry.set_keep_running(kept.id, True)

    def listening():
        with socket.socket() as client:
            return client.connect_ex(("127.0.0.1", port)) == 0
    assert until(listening)

    result = host.settle("chat")
    # A flag from before does not hold it back.
    assert {p["process_id"] for p in result["stopped"]} == {server.id, helpers.id, kept.id}
    assert result["kept"] == [] and result["failed"] == [] and not listening()
    assert not silent.exited
    assert host.registry.completion_queue.empty()


def test_what_a_settled_chat_leaves_up_no_longer_calls_it(host):
    host.chat("chat")
    kept = host.start("chat", Declared(), command="sleep 0.5; echo READY; exec sleep 60")
    kept.watch_patterns, kept.notify_on_complete = ["READY"], True
    host.settle("chat")
    assert until(lambda: "READY" in kept.output_buffer)
    host.registry.kill_process(kept.id, consume_output=False)
    assert host.registry.completion_queue.empty()


def test_a_server_that_was_to_tell_of_its_end_does_not_wake_the_settled_chat(host, monkeypatch):
    host.chat("chat")
    server = host.start("chat")
    server.notify_on_complete = True
    kill, quiet = host.registry.kill_process, []

    def killed(process_id, **more):
        # From here on the reader thread can see the exit at any moment, ahead of the kill's own bookkeeping.
        quiet.append(host.registry.is_completion_consumed(process_id) and not server.notify_on_complete)
        return kill(process_id, **more)
    monkeypatch.setattr(host.registry, "kill_process", killed)
    assert [p["process_id"] for p in host.settle("chat")["stopped"]] == [server.id]
    assert quiet == [True] and host.registry.completion_queue.empty()


@pytest.mark.parametrize("change", ["message", "reopened"])
def test_a_chat_that_moved_on_keeps_its_server(host, change):
    host.chat("chat")
    process, seen = host.start("chat"), [host.mark("chat")]
    if change == "message":
        seed_messages(host.stores["default"], "chat", {"role": "user", "content": "one more thing"})
    else:
        seen = []
    result = host.settle("chat", settled=seen)
    assert result["stopped"] == [] and [p["reason"] for p in result["kept"]] == ["chat_open"]
    assert not process.exited


def test_a_projects_services_stop_with_its_last_open_chat(host):
    bakery = project("Bakery")
    for chat in ("menu", "photos", "drafts"):
        host.chat(chat, bakery)
    host.chat("alone")
    menu, photos, alone = host.start("menu"), host.start("photos"), host.start("alone")
    kept = host.start("photos")
    host.registry.set_keep_running(kept.id, True)
    host.stores["default"].sessions.set_archived("drafts", True)

    first = host.settle("menu")
    assert first["stopped"] == []
    assert [(p["process_id"], p["reason"], p["project_name"], p["open_chats"]) for p in first["kept"]] == [
        (menu.id, "project", "Bakery", 1)]
    assert not menu.exited

    last = host.settle("photos", settled=[host.mark("menu"), host.mark("photos")])
    assert {p["process_id"] for p in last["stopped"]} == {menu.id, photos.id, kept.id}
    assert last["kept"] == [] and not alone.exited


def test_settling_both_chats_of_a_project_at_once_stops_its_services(host):
    bakery = project("Bakery")
    host.chat("menu", bakery), host.chat("photos", bakery)
    processes = {host.start("menu").id, host.start("photos").id}
    assert {p["process_id"] for p in host.settle("menu", "photos")["stopped"]} == processes


def test_a_pin_keeps_a_chat_open_unless_the_client_took_it_off(host):
    bakery = project("Bakery")
    host.chat("menu", bakery), host.chat("photos", bakery)
    process = host.start("menu")
    host.stores["default"].sessions.set_pinned("photos", True)
    marks = [host.mark("menu"), host.mark("photos")]
    assert [p["open_chats"] for p in host.settle("menu", settled=marks)["kept"]] == [1]
    assert not process.exited
    result = host.settle("menu", settled=[marks[0], {**marks[1], "unpinned": True}])
    assert [p["process_id"] for p in result["stopped"]] == [process.id]


def test_a_shared_projects_open_chat_of_another_agent_counts(host):
    shared = project("Shared", "default", "coach")
    host.chat("menu", shared)
    host.chat("run", shared, profile="coach")
    process, theirs = host.start("menu"), host.start("run", profile="coach")
    assert [p["open_chats"] for p in host.settle("menu")["kept"]] == [1]
    result = host.settle("menu", settled=[host.mark("menu"), host.mark("run", "coach")])
    assert {p["process_id"] for p in result["stopped"]} == {process.id, theirs.id}


def test_open_chats_that_cannot_be_read_leave_everything_up(host, monkeypatch):
    bakery = project("Bakery")
    host.chat("menu", bakery)
    process = host.start("menu")
    monkeypatch.setattr("hermes_cli.projects_db.get_project", lambda *a, **k: 1 / 0)
    result = host.settle("menu")
    assert result["stopped"] == [] and [p["reason"] for p in result["kept"]] == ["unconfirmed"]
    assert not process.exited


def test_a_stop_that_fails_is_told(host, monkeypatch):
    host.chat("chat")
    process = host.start("chat")
    with monkeypatch.context() as patched:
        patched.setattr(host.registry, "kill_process", lambda *a, **k: {"status": "error", "error": "still alive"})
        result = host.settle("chat")
    assert [(p["process_id"], p["error"]) for p in result["failed"]] == [(process.id, "still alive")]


# ── finished jobs ────────────────────────────────────────────────────────────


def ended(process):
    assert until(lambda: process._completion_event.is_set())
    return process


def test_a_quiet_job_is_working_then_announced_once(host):
    host.chat("chat")
    job, second, service = host.start("chat", JOB, "sleep 0.4"), host.start("chat", JOB), host.start("chat")
    assert host.counts("chat") == {"background": 3, "jobs": 2, "services": 1, "unknown": 0, "follow_ups": 0}
    assert host.finished() == {}

    ended(job)
    assert host.counts("chat")["jobs"] == 1
    row = host.finished()[job.id]
    assert (row["session_id"], row["announce"], row["failed"], row["ended_at"]) == ("chat", True, False, job.exited_at)
    assert not second.exited and not service.exited


def test_failures_are_told_apart_from_stops(host):
    host.chat("chat")
    failed, stopped, cut = ended(host.start("chat", JOB, "exit 3")), host.start("chat", JOB), host.start("chat", JOB)
    host.registry.kill_process(stopped.id)
    host.registry.kill_process(cut.id, source="gateway_shutdown")
    rows = host.finished()
    assert {event: (row["failed"], row["reason"], row["exit_code"]) for event, row in rows.items()} == {
        failed.id: (True, "exited", 3), cut.id: (True, "gateway_stopped", -15)}


def test_a_job_with_a_turn_to_come_keeps_the_chat_working(host):
    host.chat("chat")
    job = host.start("chat", JOB, "sleep 0.2")
    job.notify_on_complete = True
    ended(job)
    assert host.counts("chat")["follow_ups"] == 1 and host.finished() == {}

    host.registry.completion_queue.get_nowait()  # handed over: its turn has not begun yet
    job.follow_up_at = time.time() - 0.05
    assert host.counts("chat")["follow_ups"] == 1
    seed_messages(host.stores["default"], "chat", {"role": "assistant", "content": "It is done."})
    assert host.counts("chat") is None and host.finished() == {}


def test_a_finished_job_is_the_same_news_after_a_restart(host, monkeypatch):
    from terminal_backends import process_registry as registry_module
    host.chat("chat")
    job = ended(host.start("chat", JOB, "true"))
    before = host.finished()
    monkeypatch.setattr(registry_module, "process_registry", registry_module.ProcessRegistry())
    assert host.finished() == before and set(before) == {job.id}
    seed_messages(host.stores["default"], "chat", {"role": "user", "content": "thanks"})
    assert host.finished() == {}


def test_a_ready_server_ends_the_job_part(host):
    host.chat("chat")
    process = host.start("chat", Declared("job", "Local:"), "sleep 0.3; echo Local: http://localhost:4000; exec sleep 60")
    assert host.counts("chat")["jobs"] == 1
    assert until(lambda: process.kind == "service")
    assert host.counts("chat")["services"] == 1
    row = host.finished()[f"{process.id}:ready"]
    assert row["announce"] and not row["failed"] and row["reason"] == "ready"
    assert host.call("subagent.roster")["processes"][0]["address"] == "http://localhost:4000"


def test_a_kept_service_the_gateway_took_down_is_said_to_be_gone(host):
    host.chat("chat")
    kept, plain = host.start("chat"), host.start("chat")
    host.registry.set_keep_running(kept.id, True)
    host.registry.kill_all(source="gateway_shutdown")
    roster = host.call("subagent.roster")
    assert roster["processes"] == [] and plain.exited
    assert [(r["process_id"], r["kind"], r["reason"], r["announce"]) for r in roster["finished"]] == [
        (kept.id, "service", "gateway_stopped", False)]
