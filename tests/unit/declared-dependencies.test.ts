import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { join } from 'node:path'

/**
 * Every package the app imports is one it declares, or one the framework it
 * declares ships. `very-happy-dom` was imported by a test and arrived only
 * because `@stacksjs/testing` happened to depend on it: the day the framework
 * drops it, that test stops compiling for a reason nobody can see from here.
 */

const root = join(import.meta.dir, '../..')
const SOURCE_DIRS = ['app', 'config', 'database', 'resources', 'routes', 'scripts', 'tests', 'bench']

function readJson(path: string): { dependencies?: Record<string, string>, devDependencies?: Record<string, string> } {
  return JSON.parse(readFileSync(join(root, path), 'utf8'))
}

const manifest = readJson('package.json')
const declared = new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})])
/**
 * `stacks` is the framework: what it depends on directly, and every
 * `@stacksjs/*` package it brings in, is this app's API, versioned with it.
 * A third-party package deeper in its tree is not: that is how
 * `very-happy-dom` went unnoticed.
 */
function frameworkPackages(): Set<string> {
  const direct = Object.keys(readJson('node_modules/stacks/package.json').dependencies ?? {})
  const seen = new Set<string>(direct)
  const queue = direct.filter(name => name.startsWith('@stacksjs/'))
  while (queue.length > 0) {
    const name = queue.pop()!
    let dependencies: Record<string, string> = {}
    try {
      dependencies = readJson(`node_modules/${name}/package.json`).dependencies ?? {}
    }
    catch {
      continue
    }
    for (const dependency of Object.keys(dependencies)) {
      if (dependency.startsWith('@stacksjs/') && !seen.has(dependency)) {
        seen.add(dependency)
        queue.push(dependency)
      }
    }
  }
  return seen
}
const framework = frameworkPackages()
// better-dx ships the dev tooling, which is not declared again (AGENTS.md).
const tooling = new Set(Object.keys(readJson('node_modules/better-dx/package.json').dependencies ?? {}))

/**
 * Imported without being declared. Each entry says why. An entry nothing
 * imports any more fails the test, so the list cannot go stale.
 */
const NOT_DECLARED: Record<string, string> = {
  'cz-git': 'type-only import in the scaffold config/commit.ts, the type of the framework commit prompt',
  'ts-pantry': 'type-only import in config/deps.ts, the type of the Pantry manifest Pantry itself reads',
  'elysia': 'optional comparison target in bench/routing, skipped when absent (bench/routing/README.md)',
  'hono': 'optional comparison target in bench/routing, skipped when absent (bench/routing/README.md)',
}

const IMPORT = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm

function packageOf(specifier: string): string | undefined {
  if (specifier.startsWith('.') || specifier.startsWith('/') || /^(?:bun|node):/.test(specifier) || specifier === 'bun')
    return undefined
  const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]!
  return builtinModules.includes(name) ? undefined : name
}

function importsIn(dir: string, found: Map<string, string>): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.'))
      continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      importsIn(path, found)
      continue
    }
    if (!/\.(?:[cm]?[jt]sx?|stx)$/.test(entry.name) || entry.name.endsWith('.d.ts'))
      continue
    for (const match of readFileSync(path, 'utf8').matchAll(IMPORT)) {
      const name = packageOf(match[1]!)
      if (name && !found.has(name))
        found.set(name, path.slice(root.length + 1))
    }
  }
}

const imported = new Map<string, string>()
for (const dir of SOURCE_DIRS)
  importsIn(join(root, dir), imported)

describe('declared dependencies', () => {
  test('every imported package is declared, part of the framework, or explained', () => {
    const undeclared = [...imported]
      .filter(([name]) => !declared.has(name) && !framework.has(name) && !tooling.has(name) && !(name in NOT_DECLARED))
      .map(([name, file]) => `${name} (imported by ${file})`)

    expect(undeclared).toEqual([])
  })

  test('every exception is still imported and still undeclared', () => {
    const stale = Object.keys(NOT_DECLARED).filter(name => !imported.has(name) || declared.has(name))

    expect(stale).toEqual([])
  })

  test('nothing better-dx ships is declared again', () => {
    expect([...declared].filter(name => tooling.has(name))).toEqual([])
  })
})
