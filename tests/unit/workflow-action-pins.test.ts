import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * A tag can be moved to other code after review; a commit cannot. The deploy
 * job holds the production SSH key and every production secret, so each
 * action a workflow runs is pinned to a full commit SHA, with the version it
 * was in a comment for whoever bumps it.
 */
const workflows = join(import.meta.dir, '../../.github/workflows')

function actionReferences(): Array<{ file: string, line: number, text: string }> {
  return readdirSync(workflows)
    .filter(file => file.endsWith('.yml') || file.endsWith('.yaml'))
    .flatMap(file => readFileSync(join(workflows, file), 'utf8').split('\n').map((text, index) => ({ file, line: index + 1, text: text.trim() })))
    .filter(({ text }) => /^(?:-\s*)?uses:/.test(text))
}

describe('GitHub Actions workflows', () => {
  test('pin every action they run to a commit SHA, with its version beside it', () => {
    const references = actionReferences()
    expect(references.length).toBeGreaterThan(0)
    const unpinned = references
      .filter(({ text }) => !/uses:\s*\.\//.test(text))
      .filter(({ text }) => !/uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d[\w.-]*$/.test(text))
      .map(({ file, line, text }) => `${file}:${line} ${text}`)
    expect(unpinned).toEqual([])
  })
})
