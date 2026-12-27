/** What a gateway keeps of a chat beside what was said in it. Each is absent from a gateway that predates it. */
export interface SessionMarks {
  /** Its newest message, by which a settle names what the user had seen of it; absent too where it has none. */
  last_message_id?: null | number
  /** When someone last read the chat, in any app (epoch seconds): 0 once marked unread, null while nobody has. */
  last_read_at?: null | number
  /** Counts the chat's turns as they start, in step with the `execution_generation` of their live events, and each time
   *  its settings change, which opening it can do. */
  runtime_generation?: number
  /** Counts the ends of its turns, and the changes made to the chat between them. */
  runtime_revision?: number
  /** When the user settled the chat (epoch seconds), to show and to sort by; null when it is not settled. */
  settled_at?: null | number
  /** Counts the chat's settles and reopens, for naming one of them whatever the clocks say; 0 before the first, and
   *  negative once the chat was used after the last. */
  settle_revision?: number
}
