/**
 * The generated documentation media: what `buddy docs:screenshots` and
 * `buddy docs:stories` write, kept out of git and published as one archive.
 *
 * Every capture rewrites tens of megabytes of PNG and MP4, so committing it
 * grew the repository by gigabytes. Instead `.github/workflows/docs-media.yml`
 * packs the output and uploads it as the single asset of the `docs-media`
 * GitHub release, and anything that builds or checks the docs fetches it first:
 *
 *   bun scripts/docs-media.ts pack <archive>   pack the generated output
 *   bun scripts/docs-media.ts fetch            replace it with the published one
 *
 * The archive restores the files to the paths the docs already link to
 * (`/screens/<id>/<profile>-<viewport>.png`, `/stories/`), so no page changes.
 */
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

/** Where the generated output lives, relative to the repository root. */
export const DOCS_MEDIA_PATHS = [
  'docs/screens.md',
  'docs/public/screens',
  'docs/stories',
  'docs/public/stories',
] as const

export const DOCS_MEDIA_RELEASE = 'docs-media'
export const DOCS_MEDIA_ASSET = 'docs-media.tar.gz'
export const DOCS_MEDIA_URL = `https://github.com/stacksjs/tipami/releases/download/${DOCS_MEDIA_RELEASE}/${DOCS_MEDIA_ASSET}`

const root = resolve(import.meta.dir, '..')

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false)
}

function tar(args: string[]): void {
  const result = Bun.spawnSync(['tar', ...args], {
    cwd: root,
    // No macOS resource-fork entries (._*) in an archive packed on a Mac.
    env: { ...process.env, COPYFILE_DISABLE: '1' },
    stdout: 'ignore',
    stderr: 'inherit',
  })
  if (!result.success)
    throw new Error(`tar ${args[0]} exited with ${result.exitCode}`)
}

async function pack(archive: string | undefined): Promise<void> {
  if (!archive)
    throw new Error('Usage: bun scripts/docs-media.ts pack <archive.tar.gz>')

  for (const path of DOCS_MEDIA_PATHS) {
    if (!await exists(join(root, path)))
      throw new Error(`${path} is missing. Run buddy docs:screenshots and buddy docs:stories first.`)
  }

  tar(['-czf', resolve(archive), ...DOCS_MEDIA_PATHS])
  console.log(`Packed ${DOCS_MEDIA_PATHS.join(', ')} into ${archive} (${(await stat(resolve(archive))).size} bytes).`)
}

/**
 * Downloads the published archive, retrying because the release asset is
 * replaced in place and is briefly absent while a new one uploads.
 */
async function download(url: string, attempts = 5): Promise<Uint8Array> {
  let failure = ''
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) })
      if (response.ok)
        return new Uint8Array(await response.arrayBuffer())
      failure = `HTTP ${response.status}`
    }
    catch (error) {
      failure = error instanceof Error ? error.message : String(error)
    }
    if (attempt < attempts)
      await Bun.sleep(attempt * 5_000)
  }
  throw new Error(`Could not download ${url}: ${failure}`)
}

async function fetchMedia(): Promise<void> {
  const bytes = await download(DOCS_MEDIA_URL)
  const scratch = await mkdtemp(join(tmpdir(), 'tipami-docs-media-'))
  try {
    const archive = join(scratch, DOCS_MEDIA_ASSET)
    await Bun.write(archive, bytes)
    // Listing first proves the archive is whole (gzip carries a checksum)
    // before anything already on disk is removed.
    tar(['-tzf', archive])
    for (const path of DOCS_MEDIA_PATHS)
      await rm(join(root, path), { recursive: true, force: true })
    tar(['-xzf', archive])
  }
  finally {
    await rm(scratch, { recursive: true, force: true })
  }
  console.log(`Restored ${DOCS_MEDIA_PATHS.join(', ')} from ${DOCS_MEDIA_URL}.`)
}

if (import.meta.main) {
  const [command, argument] = process.argv.slice(2)
  if (command === 'pack')
    await pack(argument)
  else if (command === 'fetch')
    await fetchMedia()
  else
    throw new Error('Usage: bun scripts/docs-media.ts <pack <archive>|fetch>')
}
