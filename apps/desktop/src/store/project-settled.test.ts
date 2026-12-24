import { expect, it } from 'vitest'

import { makeSessionInfo } from '@/test/session-info'

import { chatsSettledWithProject, isProjectSettled } from './project-settled'

const project = { createdAt: 1, id: 'p', name: 'Website' }
const settled = { ...project, settledAt: 100 }
const chat = (id: string, last_active: number, settled_at: number) => makeSessionInfo({ id, last_active, settled_at })

it('an empty project the user did not settle stays listed', () => {
  expect(isProjectSettled(project, { openChats: 0, settledChats: [] })).toBe(false)
  expect(isProjectSettled(project, { openChats: 0, settledChats: [chat('a', 50, 90)] })).toBe(false)
})

it('a settled project comes back with an open chat, or one that was active since', () => {
  expect(isProjectSettled(settled, { openChats: 0, settledChats: [] })).toBe(true)
  expect(isProjectSettled(settled, { openChats: 0, settledChats: [chat('a', 50, 101)] })).toBe(true)
  expect(isProjectSettled(settled, { openChats: 1, settledChats: [chat('a', 50, 101)] })).toBe(false)
  expect(isProjectSettled(settled, { openChats: 0, settledChats: [chat('a', 150, 160)] })).toBe(false)
})

it('reopening a project leaves chats that were settled before it on the shelf', () => {
  const sessions = [chat('with', 50, 101), chat('before', 50, 80)]

  expect(
    chatsSettledWithProject({ owner: { connectionId: null, profile: 'default' }, project: settled, sessions })
  ).toEqual([sessions[0]])
})
