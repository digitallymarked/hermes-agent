/** Reads "this is for the Hitmark project" in a prompt the user typed. A chat is filed on the strength of
 *  this, so only a sentence that says so outright counts: a mention, a question, a negation or anything
 *  quoted does not. */

const normalize = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

const QUOTED = /"([^"\n]*)"|“([^”]*)”|«([^»]*)»|„([^“”]*)[“”]/g

/** The user's own words. Quotation marks around a project's name alone are only punctuation. */
function withoutQuotes(text: string, names: ReadonlySet<string>): string {
  return text
    .replace(/(```|~~~)[\s\S]*?(\1|$)/g, '\n')
    .replace(/`[^`\n]*`/g, ' … ')
    .replace(/^\s*>.*$/gm, '')
    .replace(QUOTED, (_match, ...groups: (string | undefined)[]) => {
      const inner = groups.slice(0, 4).find(group => group !== undefined) ?? ''

      return names.has(normalize(inner)) ? inner : ' … '
    })
}

const CHAT = '(?:this|it)(?:\\s+(?:chat|thread|conversation|one))?'
const NAME = '(?:(?:the|my|our)\\s+)?(?:(?<before>\\S.*?)\\s+project|project\\s+(?<after>\\S.*?))'
const END = '(?=\\s*(?:$|[,;:]|\\s[-–—]\\s))'

const REQUESTS = [
  new RegExp(
    `^${CHAT}\\s+(?:is\\s+for|is\\s+part\\s+of|belongs\\s+(?:to|in)|goes\\s+(?:to|in|into|under))\\s+${NAME}${END}`,
    'iu'
  ),
  new RegExp(`^(?:please\\s+)?(?:move|add|file|put|assign)\\s+${CHAT}\\s+(?:to|in|into|under)\\s+${NAME}${END}`, 'iu'),
  new RegExp(`^for\\s+${NAME}\\s*(?=:)`, 'iu')
]

/** The one project the text asks to file this chat in, or undefined when it does not clearly ask. */
export function requestedProject<P extends { id: string; name: string }>(
  text: string,
  projects: readonly P[]
): P | undefined {
  const byName = projects.map(project => ({ name: normalize(project.name), project })).filter(({ name }) => name)
  const sentences = withoutQuotes(text, new Set(byName.map(({ name }) => name))).match(/[^.!?\n]+[.!?]*/g) ?? []
  const asked = new Set<P>()

  for (const raw of sentences) {
    const sentence = raw.trim().replace(/[.!]+$/, '')

    for (const request of REQUESTS) {
      const found = request.exec(sentence)?.groups

      if (!found) {
        continue
      }

      const name = normalize(found.before ?? found.after ?? '')
      const matches = byName.filter(entry => entry.name === name || entry.name === `${name} project`)

      if (matches.length !== 1) {
        return undefined
      }

      asked.add(matches[0].project)
    }
  }

  return asked.size === 1 ? [...asked][0] : undefined
}
