/**
 * Requests whose failure nobody would hear about, found in the source.
 *
 * - `uncaught`: a `try` with a `finally` and no `catch` around a request. A
 *   lost connection throws past it, and the reader sees a button that worked
 *   for a moment and then nothing.
 * - `swallowed`: a write (`send`, `patch`, `discard`, `upload`) under a `catch`
 *   that does nothing at all.
 *
 * A request with its own `.catch(...)`, or inside an inner `try` that catches,
 * is heard and does not count.
 */
export interface SilentFailure {
  kind: 'uncaught' | 'swallowed'
  /** The function the block is in, '' when it has no name. */
  name: string
  offset: number
}

const WRITE = /(?<![\w$.])(?:send|patch|discard|upload)\s*\(/g
const REQUEST = /(?<![\w$.])(?:send|patch|discard|upload|fetch|apiGet)\s*\(/g

const blank = (text: string) => text.replace(/[^\n]/g, ' ')

/** The code with comments, strings and regular expressions blanked, every offset kept. */
function skeleton(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\/|(?<![:\\])\/\/[^\n]*|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|(?<=[=(,:!&|?]\s*)\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/g, blank)
}

/** The index just past the bracket that closes the one at `open`. */
function closing(code: string, open: number): number {
  const pairs: Record<string, string> = { '{': '}', '(': ')' }
  const [start, end] = [code[open]!, pairs[code[open]!]!]
  let depth = 0
  for (let index = open; index < code.length; index++) {
    if (code[index] === start)
      depth++
    else if (code[index] === end && --depth === 0)
      return index + 1
  }
  return code.length
}

interface TryBlock { start: number, bodyStart: number, bodyEnd: number, handler: 'none' | 'empty' | 'handles' }

function tryBlocks(code: string, original: string): TryBlock[] {
  return [...code.matchAll(/(?<![\w$.])try\s*\{/g)].map((match) => {
    const bodyStart = match.index + match[0].length
    const bodyEnd = closing(code, bodyStart - 1)
    const caught = /^\s*catch\s*(?:\([^)]*\)\s*)?\{/.exec(code.slice(bodyEnd))
    if (!caught)
      return { start: match.index, bodyStart, bodyEnd, handler: 'none' }
    const handlerStart = bodyEnd + caught[0].length
    // A handler that is empty but for a comment gives its reason, and is read by a person.
    const empty = !original.slice(handlerStart, closing(code, handlerStart - 1) - 1).trim()
    return { start: match.index, bodyStart, bodyEnd, handler: empty ? 'empty' : 'handles' }
  })
}

export function silentFailures(original: string): SilentFailure[] {
  const code = skeleton(original)
  const blocks = tryBlocks(code, original)

  /** Whether a request in the block throws into that block's own handler. */
  function asks(block: TryBlock, requests: RegExp): boolean {
    return [...code.slice(block.bodyStart, block.bodyEnd).matchAll(requests)].some((call) => {
      const at = block.bodyStart + call.index
      if (blocks.some(inner => inner.start > block.start && inner.handler !== 'none' && inner.bodyStart <= at && at < inner.bodyEnd))
        return false
      return !/^\s*\.(?:then\((?:[^()]|\([^()]*\))*\)\s*\.)?catch\s*\(/.test(code.slice(closing(code, at + call[0].length - 1)))
    })
  }

  function nameAt(offset: number): string {
    const named = [...code.slice(0, offset).matchAll(/(?<![\w$.])(?:async\s+)?function\s*\*?\s*([\w$]+)|(?<![\w$.])(?:const|let)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^()]*\)|[\w$]+)(?::[^=]+)?\s*=>/g)]
    return named.at(-1)?.slice(1).find(Boolean) ?? ''
  }

  return blocks.flatMap((block): SilentFailure[] => {
    if (block.handler === 'none' && asks(block, REQUEST))
      return [{ kind: 'uncaught', name: nameAt(block.start), offset: block.start }]
    if (block.handler === 'empty' && asks(block, WRITE))
      return [{ kind: 'swallowed', name: nameAt(block.start), offset: block.start }]
    return []
  })
}
