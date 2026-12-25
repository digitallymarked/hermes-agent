"""Settling a project: the folder keeps its identity, remembers when it was settled, and can be reopened."""

from __future__ import annotations

import sqlite3
import time

import pytest

from hermes_cli import projects_db as pdb
from tests.waiting import wait_until
from tui_gateway import server


@pytest.fixture(autouse=True)
def isolated_home(tmp_path, monkeypatch):
    home = tmp_path / ".hermes"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    return home


def _call(method, params):
    resp = server._methods[method](1, params)
    assert "error" not in resp, resp
    return resp["result"]


def _listed(payload, pid):
    return next(p for p in payload["projects"] if p["id"] == pid)


def test_settling_a_project_is_remembered_and_changes_nothing_else(tmp_path):
    site = _call("projects.create", {"name": "Site", "folders": [str(tmp_path / "site")], "color": "red"})["project"]
    other = _call("projects.create", {"name": "Empty", "folders": [str(tmp_path / "empty")]})["project"]
    assert site["settled_at"] is None

    before = time.time()
    _call("projects.settle", {"id": site["id"]})

    listed = _call("projects.list", {})
    settled = _listed(listed, site["id"])
    assert before <= settled["settled_at"] <= time.time()
    assert {**settled, "settled_at": None} == site
    assert _listed(listed, other["id"]) == other


def test_reopening_a_project_clears_the_mark(tmp_path):
    pid = _call("projects.create", {"name": "Site", "folders": [str(tmp_path)]})["project"]["id"]
    _call("projects.settle", {"id": pid})

    payload = _call("projects.settle", {"id": pid, "reopen": True})

    assert _listed(payload, pid)["settled_at"] is None


def test_an_undo_reopens_the_settle_it_was_given_and_no_later_one(tmp_path):
    pid = _call("projects.create", {"name": "Site", "folders": [str(tmp_path)]})["project"]["id"]
    mine = _listed(_call("projects.settle", {"id": pid}), pid)["settled_at"]
    _call("projects.settle", {"id": pid, "reopen": True})
    wait_until(lambda: time.time() > mine, what="the clock to pass the first settle")
    theirs = _listed(_call("projects.settle", {"id": pid}), pid)["settled_at"]

    assert _listed(_call("projects.settle", {"id": pid, "reopen": True, "settled_at": mine}), pid)["settled_at"] == theirs
    assert _listed(_call("projects.settle", {"id": pid, "reopen": True, "settled_at": theirs}), pid)["settled_at"] is None

    contradiction = server._methods["projects.settle"](1, {"id": pid, "settled_at": theirs})
    assert contradiction["error"]["code"] == 5063
    assert _listed(_call("projects.list", {}), pid)["settled_at"] is None


def test_settling_an_unknown_project_is_refused():
    assert server._methods["projects.settle"](1, {"id": "nope"})["error"]["code"] == 5062


@pytest.mark.parametrize("params", [{}, {"reopen": True}, {"reopen": True, "settled_at": 1.0}])
def test_an_agent_that_leaves_the_project_meanwhile_is_told_that_nothing_was_settled(isolated_home, tmp_path, monkeypatch, params):
    """Answered as a success, the app would go on and settle the agent's chats under a project it no longer has."""
    worker = isolated_home / "profiles" / "worker"
    worker.mkdir(parents=True)
    (worker / "config.yaml").write_text("{}\n", encoding="utf-8")
    pid = _call("projects.create", {
        "name": "Shared", "folders": [str(tmp_path / "shared")], "agents": ["default", "worker"]})["project"]["id"]
    get_project = pdb.get_project

    def found_then_left(conn, *args, **kwargs):
        project = get_project(conn, *args, **kwargs)
        with pdb.write_txn(conn):
            conn.execute("DELETE FROM project_agents WHERE profile = 'default'")
        return project

    monkeypatch.setattr(pdb, "get_project", found_then_left)
    assert server._methods["projects.settle"](1, {"id": pid, **params})["error"]["code"] == 5062


def test_an_agent_settling_a_shared_project_leaves_it_open_for_the_other_agent(isolated_home, tmp_path, monkeypatch):
    worker = isolated_home / "profiles" / "worker"
    worker.mkdir(parents=True)
    (worker / "config.yaml").write_text("{}\n", encoding="utf-8")
    pid = _call("projects.create", {
        "name": "Shared", "folders": [str(tmp_path / "shared")], "agents": ["default", "worker"]})["project"]["id"]
    settled_at = _listed(_call("projects.settle", {"id": pid}), pid)["settled_at"]

    monkeypatch.setenv("HERMES_HOME", str(worker))
    assert _listed(_call("projects.list", {}), pid)["settled_at"] is None
    # The other agent settles it too, a chat of its own is still running, and the app takes the mark back.
    _call("projects.settle", {"id": pid})
    assert _listed(_call("projects.settle", {"id": pid, "reopen": True}), pid)["settled_at"] is None

    monkeypatch.setenv("HERMES_HOME", str(isolated_home))
    assert _listed(_call("projects.list", {}), pid)["settled_at"] == settled_at


@pytest.mark.parametrize("shared", [False, True], ids=["one agent's store", "a store shared by agents"])
def test_a_store_from_before_settling_gains_the_mark_and_keeps_its_projects(tmp_path, shared):
    path = tmp_path / "old.db"
    with sqlite3.connect(path) as old:
        old.execute("CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,"
                    " description TEXT, created_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0)")
        old.execute("INSERT INTO projects VALUES ('p_1', 'site', 'Site', NULL, 1, 0)")
        if shared:
            old.execute("CREATE TABLE project_agents (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,"
                        " profile TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (project_id, profile))")
            old.execute("INSERT INTO project_agents VALUES ('p_1', 'default', 1)")
    old.close()

    with pdb.connect_closing(path) as conn:
        assert pdb.get_project(conn, "p_1").settled_at is None
        pdb.settle_project(conn, "p_1")
        assert pdb.get_project(conn, "p_1").settled_at is not None
