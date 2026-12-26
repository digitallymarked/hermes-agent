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

  return page
}

/** The chats that are not settled, whichever section has them. */
const list = (page: Page) => page.locator('.portal-inbox .portal-agent-sessions')
const shelf = (page: Page) => page.getByRole('region', { exact: true, name: 'Settled' })
/** The agents' own lists, which are there in place of the Inbox. */
const byAgent = (page: Page) => page.locator('[data-slot="agent-section"]')
const chat = (where: Locator, title: string) => where.getByText(title, { exact: true })

async function switchOffOneList(page: Page) {
  await page.evaluate(() => {
    window.location.hash = '#/settings?tab=config:appearance'
  })
  await page.getByRole('switch', { exact: true, name: 'One list of chats' }).click()
  await page.evaluate(() => {
    window.location.hash = '#/'
  })
}

/** Settle or reopen one chat by its row's own button. */
async function press(where: Locator, verb: 'Reopen' | 'Settle', title: string) {
  await chat(where, title).hover()
  await where.getByRole('button', { exact: true, name: `${verb}: ${title}` }).click()
}

/** Settle or reopen the picked chats by the strip that counts them. */
async function pressStrip(page: Page, verb: 'Reopen' | 'Settle', count: number) {
  const strip = page.getByRole('toolbar', { exact: true, name: `${count} selected` })
  await strip.getByRole('button', { exact: true, name: verb }).click()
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
      await expect(chat(list(page), 'Plan the trip')).toBeVisible()
      await expect(shelf(page)).toHaveCount(0)

      // One chat, and Undo while it is on offer. The offer is made once the gateway has settled the chat.
      await press(list(page), 'Settle', 'Plan the trip')
      const undo = page
        .getByRole('region', { name: 'Notifications' })
        .getByRole('button', { exact: true, name: 'Undo' })
      await expect(undo).toBeVisible()
      expect(settled()).toEqual(['trip'])
      await expect(chat(list(page), 'Plan the trip')).toHaveCount(0)
      await undo.click()
      await expect(chat(list(page), 'Plan the trip')).toBeVisible()
      await expect(shelf(page)).toHaveCount(0)
      await expect.poll(settled).toEqual([])

      // Several at once: they are on the shelf after a reload too, and no other chat is.
      await chat(list(page), 'Site task 01').click({ modifiers: ['ControlOrMeta'] })
      await chat(list(page), 'Site task 03').click({ modifiers: ['Shift'] })
      await pressStrip(page, 'Settle', 3)
      await shelf(page)
        .getByRole('button', { name: /^Settled/ })
        .click()
      await expect(chat(shelf(page), 'Site task 02')).toBeVisible()
      await expect.poll(settled).toEqual(['site-1', 'site-2', 'site-3'])
      await page.reload()
      await expect(chat(shelf(page), 'Site task 02')).toBeVisible({ timeout: 120_000 })
      await expect(chat(list(page), 'Plan the trip')).toBeVisible()
      await expect(chat(list(page), 'Unrelated chat')).toBeVisible()
      await expect(list(page).getByText(/^Site task/)).toHaveCount(0)

      // Back from its own row, and together.
      await press(shelf(page), 'Reopen', 'Site task 02')
      await expect(chat(list(page), 'Site task 02')).toBeVisible()
      await expect.poll(settled).toEqual(['site-1', 'site-3'])
      await chat(shelf(page), 'Site task 01').click({ modifiers: ['ControlOrMeta'] })
      await chat(shelf(page), 'Site task 03').click({ modifiers: ['ControlOrMeta'] })
      await pressStrip(page, 'Reopen', 2)
      await expect(list(page).getByText(/^Site task/)).toHaveCount(3)
      await expect(shelf(page)).toHaveCount(0)
      await expect.poll(settled).toEqual([])

      // Reading a settled chat leaves it settled. Writing in it brings it back.
      await press(list(page), 'Settle', 'Plan the trip')
      await chat(shelf(page), 'Plan the trip').click()
      await expect(page.getByText('Answer in Plan the trip')).toBeVisible()
      await expect(chat(shelf(page), 'Plan the trip')).toBeVisible()
      provider.script('U1-back', [{ text: ['Picking this back up.'] }])
      await send(page, 'U1-back one more thing')
      await expect(page.getByText('Picking this back up.')).toBeVisible()
      expect(settled()).toEqual([])
      await expect(chat(list(page), 'Plan the trip')).toBeVisible()
      await expect(shelf(page)).toHaveCount(0)
    } finally {
      db.close()
    }
  })
})

test('the sidebar is one list where nobody has chosen, and by agent once that is switched off, after a reload too', async () => {
  await withWebapp('sidebar-as-shipped', async (sandbox, _provider, browser) => {
    const page = await openInbox(sandbox, browser, [['trip', 'Plan the trip']])
    await expect(chat(list(page), 'Plan the trip')).toBeVisible()
    await expect(byAgent(page)).toHaveCount(0)

    await switchOffOneList(page)
    await expect(chat(byAgent(page), 'Plan the trip')).toBeVisible()
    await expect(list(page)).toHaveCount(0)
    await page.reload()
    await expect(chat(byAgent(page), 'Plan the trip')).toBeVisible({ timeout: 120_000 })
    await expect(list(page)).toHaveCount(0)
  })
})

test('with One list of chats switched off a settled chat is listed like any other, and nothing settles', async () => {
  await withWebapp('sidebar-settle-off', async (sandbox, _provider, browser) => {
    const page = await openInbox(sandbox, browser, [
      ['other', 'Unrelated chat'],
      ['trip', 'Plan the trip']
    ])
    await press(list(page), 'Settle', 'Plan the trip')
    await expect(chat(list(page), 'Plan the trip')).toHaveCount(0)
    await expect(shelf(page)).toBeVisible()

    await switchOffOneList(page)
    const agents = byAgent(page)
    await expect(chat(agents, 'Unrelated chat')).toBeVisible()
    await expect(chat(agents, 'Plan the trip')).toBeVisible()
    await expect(shelf(page)).toHaveCount(0)
    await chat(agents, 'Plan the trip').hover()
    await expect(page.getByRole('button', { name: /^(Reopen|Settle|Undo)\b/ })).toHaveCount(0)
    await chat(agents, 'Plan the trip').click({ button: 'right' })
    await expect(page.getByRole('menuitem', { exact: true, name: 'Pin' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: /^(Reopen|Select|Settle)$/ })).toHaveCount(0)
  })
})
