/**
 * A key for each line somebody sends in a chat.
 *
 * When the answer to a sent line is lost, nobody on this side knows whether
 * the line arrived, and the person sends it again. The same words keep their
 * key until one attempt is answered, so the server can tell the second copy
 * from a second line.
 */
export function lineKeys(newKey: () => string | Promise<string>) {
  const waiting = new Map<string, string>()

  return {
    async keyFor(text: string): Promise<string> {
      const key = waiting.get(text) ?? await newKey()
      waiting.set(text, key)
      return key
    },
    /** The line was answered: the same words after this are a new line. */
    sent(text: string): void {
      waiting.delete(text)
    },
    /** Another conversation: none of its lines were tried here. */
    clear(): void {
      waiting.clear()
    },
  }
}
