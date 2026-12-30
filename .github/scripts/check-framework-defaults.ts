import { lstatSync } from 'node:fs'
import process from 'node:process'

/**
 * Verify that the framework defaults match the installed Stacks version.
 *
 * When defaults are vendored under `storage/framework/defaults`, compare
 * `.stacks-sync.json` against `node_modules/stacks/package.json`. When defaults
 * come directly from `node_modules/@stacksjs/defaults`, compare the installed
 * package version instead.
 */
export function defaultsProblem(synced: string | undefined, installed: string | undefined): string | null {
  if (!installed)
    return 'Stacks is not installed. Run `bun install` first.'
  if (!synced)
    return 'storage/framework/defaults/.stacks-sync.json names no version.'
  if (synced !== installed)
    return `storage/framework/defaults is from Stacks ${synced}, but ${installed} is installed. Run \`./buddy upgrade\` and commit what it changes.`
  return null
}

function isVendoredDirectory(path: string): boolean {
  try {
    return lstatSync(new URL(`../../${path}`, import.meta.url)).isDirectory()
  }
  catch {
    return false
  }
}

if (import.meta.main) {
  const versionIn = async (path: string) => {
    const file = Bun.file(new URL(`../../${path}`, import.meta.url))
    return await file.exists() ? (await file.json() as { version?: string }).version : undefined
  }
  const installed = await versionIn('node_modules/stacks/package.json')
  const defaultsManifest = isVendoredDirectory('storage/framework/defaults')
    ? 'storage/framework/defaults/.stacks-sync.json'
    : 'node_modules/@stacksjs/defaults/package.json'
  const problem = defaultsProblem(await versionIn(defaultsManifest), installed)
  if (problem) {
    console.error(problem)
    process.exitCode = 1
  }
  else {
    console.log(`The framework defaults match Stacks ${installed}.`)
  }
}
