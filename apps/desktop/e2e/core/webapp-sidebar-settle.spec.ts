import { execFileSync } from 'node:child_process'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { type Browser, expect, type Locator, type Page, test } from '@playwright/test'

import { seedUiPreferences, SIDEBAR_AS_SHIPPED } from '../ui-preferences-seed'

import { composer, coreAppEnv, type CoreSandbox, REPO_ROOT, send, webappLaunchLink, withWebapp } from './harness'

const SEED = `
import json, os
from gateway.owner_identity import host_owner_subject
from persistence.conversation.messages import NewMessage
from persistence.conversation.sessions import NewSession
from persistence_assembly import open_persistence, profile_scope

with open_persistence(profile_scope()) as db:
    for sid, title in json.loads(os.environ["SEED_CHATS"]):
        db.sessions.create(NewSession(session_id=sid, source="desktop", model="mock-model",
                                      user_id=host_owner_subject()))
        db.sessions.set_title(sid, title)
        db.messages.append_batch(sid, [
            NewMessage.from_live({"role": "user", "content": f"Question in {title}"}),
            NewMessage.from_live({"role": "assistant", "content": f"Answer in {title}"}),
        ])
`

const inbox = (page: Page) => page.locator('.portal-inbox-scroll')
const drawer = (page: Page) => page.getByRole('region', { exact: true, name: 'Settled' })
const byAgent = (page: Page) => page.locator('[data-slot="agent-section"]')
const chat = (where: Locator, title: string) => where.getByText(title, { exact: true })

async function switchOffOneList(page: Page) {
  await page.getByRole('button', { exact: true, name: 'Filters' }).click()
  const choice = page.getByRole('menuitemcheckbox', { name: 'One list of chats' })
  await expect(choice).toBeChecked()
  await choice.click()
}

/** The Webapp with the sidebar as shipped and these chats (id and title) in it, the last one the newest. */
async function openInbox(sandbox: CoreSandbox, browser: Browser, chats: [id: string, title: string][]) {
  execFileSync(process.env.HERMES_E2E_PYTHON || 'python3', ['-c', SEED], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...coreAppEnv(sandbox), SEED_CHATS: JSON.stringify(chats) },
    timeout: 60_000
  })
  seedUiPreferences(sandbox.hermesHome, SIDEBAR_AS_SHIPPED)

  const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { height: 900, width: 1360 } })
  await page.addInitScript(() => {
    localStorage.setItem('hermes:update-toast-snooze-until', String(Date.now() + 86_400_000))
  })
  await page.goto(webappLaunchLink(sandbox))
  await expect(composer(page)).toBeVisible({ timeout: 120_000 })
  // As shipped it is the one list: nobody has chosen.
  await expect(inbox(page)).toBeVisible()
  await expect(byAgent(page)).toHaveCount(0)

  return page
}

async function press(where: Locator, verb: 'Reopen' | 'Settle', title: string) {
  await chat(where, title).hover()
  await where.getByRole('button', { exact: true, name: `${verb}: ${title}` }).click()
}

async function pressToolbar(page: Page, verb: 'Reopen' | 'Settle', count: number) {
  const toolbar = page.getByRole('toolbar', { exact: true, name: `${count} selected` })
  await toolbar.getByRole('button', { exact: true, name: verb }).click()
}

test('chats settle alone or together, and come back by Undo, by Reopen or by being written to', async () => {
  await withWebapp('sidebar-settle', async (sandbox, provider, browser) => {
    const page = await openInbox(sandbox, browser, [
      ['other', 'Unrelated chat'],
      ['trip', 'Plan the trip'],
      ['site-1', 'Site task 01'],
      ['site-2', 'Site task 02'],
      ['site-3', 'Site task 03']
    ])

    const db = new DatabaseSync(path.join(sandbox.hermesHome, 'state.db'), { readOnly: true })

    const settled = () =>
      db
        .prepare('SELECT id FROM sessions WHERE settled_at IS NOT NULL ORDER BY id')
        .all()
        .map(row => row.id)

    try {
      await press(inbox(page), 'Settle', 'Plan the trip')

      const undo = page
        .getByRole('region', { name: 'Notifications' })
        .getByRole('button', { exact: true, name: 'Undo' })

      await expect(undo).toBeVisible()
      expect(settled()).toEqual(['trip'])
      await expect(chat(inbox(page), 'Plan the trip')).toHaveCount(0)
      await undo.click()
      await expect(chat(inbox(page), 'Plan the trip')).toBeVisible()
      await expect(drawer(page)).toHaveCount(0)
      await expect.poll(settled).toEqual([])

      // Several at once, still settled after a reload.
      await page.getByRole('button', { exact: true, name: 'Select chats' }).click()
      await chat(inbox(page), 'Site task 01').click()
      await chat(inbox(page), 'Site task 03').click({ modifiers: ['Shift'] })
      await pressToolbar(page, 'Settle', 3)
      await drawer(page)
        .getByRole('button', { name: /^Settled/ })
        .click()
      await expect(chat(drawer(page), 'Site task 02')).toBeVisible()
      await expect.poll(settled).toEqual(['site-1', 'site-2', 'site-3'])
      await page.reload()
      await expect(chat(drawer(page), 'Site task 02')).toBeVisible({ timeout: 120_000 })
      await expect(chat(inbox(page), 'Unrelated chat')).toBeVisible()
      await expect(inbox(page).getByText(/^Site task/)).toHaveCount(0)

      await press(drawer(page), 'Reopen', 'Site task 02')
      await expect(chat(inbox(page), 'Site task 02')).toBeVisible()
      await expect.poll(settled).toEqual(['site-1', 'site-3'])

      // Reading a settled chat leaves it settled. Writing in it brings it back.
      await press(inbox(page), 'Settle', 'Plan the trip')
      await chat(drawer(page), 'Plan the trip').click()
      await expect(page.getByText('Answer in Plan the trip')).toBeVisible()
      await expect(chat(drawer(page), 'Plan the trip')).toBeVisible()
      provider.script('U1-back', [{ text: ['Picking this back up.'] }])
      await send(page, 'U1-back one more thing')
      await expect(page.getByText('Picking this back up.')).toBeVisible()
      await expect(chat(inbox(page), 'Plan the trip')).toBeVisible()
      expect(settled()).toEqual(['site-1', 'site-3'])

      // The sidebar by agent lists settled chats like any other.
      await switchOffOneList(page)
      await expect(byAgent(page)).toBeVisible()
      await expect(chat(byAgent(page), 'Site task 01')).toBeVisible()

      // Switched off, it stays off.
      await page.reload()
      await expect(chat(byAgent(page), 'Site task 01')).toBeVisible({ timeout: 120_000 })
      await expect(inbox(page)).toHaveCount(0)
    } finally {
      db.close()
    }
  })
})
