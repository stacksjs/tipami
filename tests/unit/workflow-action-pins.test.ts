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

  test('keep pantry action input versions aligned with the pinned action tag and buddy script', () => {
    const buddy = readFileSync(join(workflows, '../../buddy'), 'utf8')
    const buddyVersion = buddy.match(/PANTRY_VERSION="\$\{PANTRY_VERSION:-([^}]+)\}"/)?.[1]
    expect(buddyVersion).toBeTruthy()

    const mismatches: string[] = []
    for (const file of readdirSync(workflows).filter(name => name.endsWith('.yml') || name.endsWith('.yaml'))) {
      const lines = readFileSync(join(workflows, file), 'utf8').split('\n')
      for (let i = 0; i < lines.length; i++) {
        const tag = lines[i]!.match(/uses:\s*pantry-pm\/pantry\/packages\/action@[0-9a-f]{40} # v(\d[\w.-]*)/)?.[1]
        if (!tag)
          continue
        const block = lines.slice(i + 1, i + 6).join('\n')
        const inputVersion = block.match(/^\s*version:\s*['"]?([\d.]+)['"]?/m)?.[1]
        if (inputVersion !== tag || inputVersion !== buddyVersion)
          mismatches.push(`${file}:${i + 1} tag=${tag} input=${inputVersion ?? 'missing'} buddy=${buddyVersion}`)
      }
    }
    expect(mismatches).toEqual([])
  })

  test('publishes GitHub releases and Pantry Marketplace artifacts through the Pantry release action', () => {
    const releaseWorkflow = readFileSync(join(workflows, 'release.yml'), 'utf8')
    expect(releaseWorkflow).toContain("release: 'true'")
    expect(releaseWorkflow).toContain('release-files: release/*')
    expect(releaseWorkflow).toContain("release-checksums: 'true'")
    expect(releaseWorkflow).toContain('release-changelog: auto')
    expect(releaseWorkflow).toContain('release-attach-changelog: section')
    expect(releaseWorkflow).toContain("release-pantry: 'true'")
    expect(releaseWorkflow).toContain('release-pantry-domain: github.com/stacksjs/tipami')
    expect(releaseWorkflow).toContain('release-pantry-artifact: ${{ steps.macos_artifact.outputs.dmg }}')
    expect(releaseWorkflow).toContain('release-pantry-platform: darwin-arm64')
    expect(releaseWorkflow).toContain('release-source-revision: ${{ steps.tag.outputs.revision }}')
    expect(releaseWorkflow).toContain('token: ${{ secrets.PANTRY_TOKEN }}')
    expect(releaseWorkflow).toContain('release-token: ${{ secrets.GITHUB_TOKEN }}')
  })
})
