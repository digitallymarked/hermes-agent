import { describe, expect, it } from 'vitest'

import { requestedProject } from './project-request'

const projects = [
  { id: 'hit', name: 'Hitmark' },
  { id: 'tt', name: 'Table Tennis Visualization' },
  { id: 'web', name: 'Website' }
]
const asked = (text: string) => requestedProject(text, projects)?.id

describe('requestedProject', () => {
  it.each([
    ['This is for the Hitmark project', 'hit'],
    ["this is for the hitmark project. Let's fix the tooltip", 'hit'],
    ['Fix the tooltip. This chat is for the Hitmark project.', 'hit'],
    ['this thread belongs to the table tennis visualization project', 'tt'],
    ['This is for project Website', 'web'],
    ['Move this chat to the Website project', 'web'],
    ['please file this under the “Hitmark” project', 'hit'],
    ['Add this to the table-tennis visualization project', 'tt'],
    ['For the Hitmark project: tighten the spacing', 'hit']
  ])('reads %j as a request', (text, id) => expect(asked(text)).toBe(id))

  it.each([
    'Compare this with the Hitmark project',
    'Hitmark is great',
    'What is the Hitmark project?',
    'Is this for the Hitmark project?',
    'This is not for the Hitmark project',
    "This isn't for the Hitmark project",
    'This is for Hitmark',
    'If this is for the Hitmark project, tell me',
    'She said this is for the Hitmark project',
    'This is for the Hitmark project or the Website project',
    'This is for the Hitmark project. This is for the Website project.',
    'This is for the Hit project',
    'This is for the Unknown project'
  ])('leaves %j alone', text => expect(asked(text)).toBeUndefined())

  it.each([
    '> This is for the Hitmark project\n\nWhat does this mean?',
    '```\nThis is for the Hitmark project\n```',
    'Translate `This is for the Hitmark project`',
    'Rewrite this: "This is for the Hitmark project."',
    'Summarise:\n“This is for the Hitmark project”'
  ])('never reads quoted text: %j', text => expect(asked(text)).toBeUndefined())

  it('does nothing when two projects share the name', () => {
    const twins = [...projects, { id: 'hit-2', name: 'hitmark' }]

    expect(requestedProject('This is for the Hitmark project', twins)).toBeUndefined()
  })
})
