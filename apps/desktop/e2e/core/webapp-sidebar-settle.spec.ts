import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { expect, type Page, test } from '@playwright/test'

import { composer, coreAppEnv, type CoreSandbox, REPO_ROOT, send, webappLaunchLink, withWebapp } from './harness'
import { gate } from './provider'

const SEED = `
import json, os
from pathlib import Path
from gateway.session_persistence import owner_rule
from hermes_cli import projects_db as pdb
from persistence_assembly import open_persistence, profile_scope
from persistence.conversation.messages import NewMessage
from persistence.conversation.sessions import NewSession, SessionId
from tests.fixtures.storage_holder import raw_holder

home, repo = Path(os.environ["HERMES_HOME"]), os.environ["SEED_REPO"]
with pdb.connect_closing() as conn:
    project = pdb.create_project(conn, name="Website", folders=[repo])
    pid = project if isinstance(project, str) else project.id
chats = [(f"site-{i:02d}", f"Site task {i:02d}", pid, repo) for i in range(1, 31)]
chats += [("busy", "Deploy in progress", pid, repo), ("kept", "Pinned brief", pid, repo),
          ("loose", "Plan the trip", None, None), ("other", "Unrelated chat", None, None)]
with open_persistence(profile_scope(home=home)) as store:
    for sid, title, project_id, cwd in chats:
        store.sessions.create(NewSession(session_id=sid, source="desktop", model="mock-model", cwd=cwd))
        store.messages.append(SessionId(sid), NewMessage(role="user", content=f"Question in {title}"))
        store.messages.append(SessionId(sid), NewMessage(role="assistant", content=f"Answer in {title}"))
        store.sessions.set_title(SessionId(sid), title)
        store.sessions.set_read(SessionId(sid), True)
        raw_holder(store)._execute_write(lambda conn, sid=sid, project_id=project_id: conn.execute(
            "UPDATE sessions SET project_id=?, user_id=? WHERE id=?", (project_id, owner_rule().host_subject, sid)))
    store.sessions.set_pinned(SessionId("kept"), True)
    store.coordination.try_acquire_turn_lease(
        session_id="busy", holder=f"canonical:{os.environ['SEED_LIVE_PID']}:e2e", ttl_seconds=900.0)
print(json.dumps({"projectId": pid}))
`

const STORE = `
import json, os
from pathlib import Path
from persistence_assembly import open_persistence, profile_scope
from persistence.conversation.sessions import SessionQuery, SessionWindow
with open_persistence(profile_scope(home=Path(os.environ["HERMES_HOME"]))) as store:
    rows = store.sessions.list_sessions(SessionQuery(include_archived=True), SessionWindow(limit=None))
    print(json.dumps({e.session.session_id: {
        "settled": e.session.settled_at is not None, "pinned": bool(e.session.pinned),
        "archived": bool(e.session.archived), "messages": e.session.message_count} for e in rows}))
`

type Stored = Record<string, { archived: boolean; messages: number; pinned: boolean; settled: boolean }>

const python = (sandbox: CoreSandbox, script: string, env: Record<string, string> = {}) =>
  JSON.parse(
    execFileSync(process.env.HERMES_E2E_PYTHON || 'python3', ['-c', script], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...coreAppEnv(sandbox), ...env },
      timeout: 60_000
    })
  )

const agents = (page: Page) => page.locator('[data-slot="agent-section"]')
const shelf = (page: Page) => page.getByRole('region', { name: 'Settled' })
const shelfToggle = (page: Page) => shelf(page).getByRole('button', { name: /^Settled/ })
const project = (page: Page) => page.locator('[data-slot="portal-project-group"]')
const toast = (page: Page, text: RegExp) =>
  page.getByRole('region', { name: 'Notifications' }).getByText(text).filter({ visible: true }).last()

async function shot(page: Page, name: string) {
  if (process.env.SETTLE_SHOTS) {
    await page.screenshot({ path: path.join(process.env.SETTLE_SHOTS, `${name}.png`) })
  }
}

async function settleFromRow(page: Page, title: string) {
  await agents(page).getByText(title, { exact: true }).hover()
  await agents(page)
    .getByRole('button', { exact: true, name: `Settle: ${title}` })
    .click()
}

test('a settled chat waits on the shelf until it is reopened or written to, and a project settles in one step', async () => {
  await withWebapp('sidebar-settle', async (sandbox, provider, browser) => {
    const repo = path.join(sandbox.root, 'website')
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
    python(sandbox, SEED, { SEED_LIVE_PID: String(process.pid), SEED_REPO: repo })
    const before: Stored = python(sandbox, STORE)

    const context = await browser.newContext({ reducedMotion: 'reduce', viewport: { height: 900, width: 1360 } })
    const page = await context.newPage()
    await page.goto(webappLaunchLink(sandbox))
    await expect(composer(page)).toBeVisible({ timeout: 120_000 })
    await expect(agents(page).getByText('Plan the trip', { exact: true })).toBeVisible()
    await expect(shelf(page)).toHaveCount(0)
    await agents(page).getByText('Plan the trip', { exact: true }).hover()
    await shot(page, '01-row-hover')

    // One chat: out of the list, onto the shelf, still there after a reload, nothing else moved.
    await settleFromRow(page, 'Plan the trip')
    await expect(agents(page).getByText('Plan the trip', { exact: true })).toHaveCount(0)
    await shelfToggle(page).click()
    await expect(shelf(page).getByText('Plan the trip', { exact: true })).toBeVisible()
    await shot(page, '02-settled-one')
    await page.reload()
    await expect(shelf(page).getByText('Plan the trip', { exact: true })).toBeVisible({ timeout: 60_000 })
    await expect(agents(page).getByText('Plan the trip', { exact: true })).toHaveCount(0)
    await expect(agents(page).getByText('Unrelated chat', { exact: true })).toBeVisible()

    // Reopen lists it again, with no message sent.
    await shelf(page).getByText('Plan the trip', { exact: true }).hover()
    await shelf(page).getByRole('button', { exact: true, name: 'Reopen: Plan the trip' }).click()
    await expect(agents(page).getByText('Plan the trip', { exact: true })).toBeVisible()
    await expect(shelf(page)).toHaveCount(0)

    // Reading a settled chat leaves it settled; writing in it brings it back.
    await settleFromRow(page, 'Plan the trip')
    await shelf(page).getByText('Plan the trip', { exact: true }).click()
    await expect(page.getByText('Answer in Plan the trip')).toBeVisible()
    await expect(shelf(page).getByText('Plan the trip', { exact: true })).toBeVisible()
    await shot(page, '03-reading-settled')
    const hold = gate()
    provider.script('U1-back', [{ holdBeforeFinish: hold, text: ['Picking this back up.'] }])
    await send(page, 'U1-back one more thing')
    await provider.streamStarted('U1-back')
    await expect(agents(page).getByText('Plan the trip', { exact: true })).toBeVisible()
    await expect(shelf(page)).toHaveCount(0)
    await agents(page).getByText('Plan the trip', { exact: true }).hover()
    const blocked = agents(page).getByRole('button', { name: 'Settle: Plan the trip, Still running' })
    await expect(blocked).toHaveAttribute('aria-disabled', 'true')
    await shot(page, '04-back-and-running')
    hold.open()
    await expect(agents(page).getByRole('button', { exact: true, name: 'Settle: Plan the trip' })).toBeAttached()
    await expect(shelf(page)).toHaveCount(0)

    // A project: every idle chat past the loaded page goes, the running and pinned ones stay.
    await project(page).hover()
    await project(page).getByRole('button', { name: 'Project actions: Website' }).click()
    await shot(page, '05-project-menu')
    await page.getByRole('menuitem', { name: 'Settle project' }).click()
    await expect(
      toast(
        page,
        /Settled 30 chats in Website\. 1 still running or waiting for you\. Website stays in the list until then\. 1 pinned, left as is\./
      )
    ).toBeVisible()
    await expect(shelfToggle(page)).toContainText('30')
    await expect(project(page).locator('.portal-project-count')).toHaveText('1')
    await shot(page, '06-project-settled')

    const after: Stored = python(sandbox, STORE)
    const settledIds = Object.keys(after).filter(id => after[id].settled && !['loose'].includes(id))
    expect(settledIds.sort()).toEqual(
      Object.keys(before)
        .filter(id => id.startsWith('site-'))
        .sort()
    )
    expect(after.busy.settled || after.other.settled || after.kept.settled).toBe(false)
    expect(after.kept.pinned).toBe(true)
    expect(Object.values(after).some(row => row.archived)).toBe(false)
    expect(settledIds.every(id => after[id].messages === before[id].messages)).toBe(true)

    // Undo returns exactly those chats.
    await page
      .getByRole('region', { name: 'Notifications' })
      .getByRole('button', { exact: true, name: 'Undo' })
      .first()
      .click()
    await expect(shelf(page)).toHaveCount(0)
    const undone: Stored = python(sandbox, STORE)
    expect(Object.keys(undone).filter(id => id.startsWith('site-') && undone[id].settled)).toEqual([])
    await context.close()
  })
})
