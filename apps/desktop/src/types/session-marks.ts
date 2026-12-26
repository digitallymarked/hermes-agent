/** What a gateway keeps of a chat beside what was said in it. Each is absent from a gateway that predates it. */
export interface SessionMarks {
  /** When someone last read the chat, in any app (epoch seconds): 0 once marked unread, null while nobody has. */
  last_read_at?: null | number
  /** Counts the chat's turns as they start, in step with the `execution_generation` of their live events. */
  runtime_generation?: number
  /** Counts the ends of its turns, and the changes made to the chat between them. */
  runtime_revision?: number
  /** When the user settled the chat (epoch seconds); null when not. Later activity or a pin makes it active again. */
  settled_at?: null | number
  /** The project whose settling put the chat away, which is what its Reopen brings back. */
  settled_with?: null | string
}
