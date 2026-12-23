import process from 'node:process'

/**
 * The framework files under storage/framework/defaults are copied from the
 * installed Stacks. Updating one without the other type checks here and then
 * breaks at runtime, so CI says which one is behind.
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

if (import.meta.main) {
  const versionIn = async (path: string) => {
    const file = Bun.file(new URL(`../../${path}`, import.meta.url))
    return await file.exists() ? (await file.json() as { version?: string }).version : undefined
  }
  const installed = await versionIn('node_modules/stacks/package.json')
  const problem = defaultsProblem(await versionIn('storage/framework/defaults/.stacks-sync.json'), installed)
  if (problem) {
    console.error(problem)
    process.exitCode = 1
  }
  else {
    console.log(`The framework defaults match Stacks ${installed}.`)
  }
}
