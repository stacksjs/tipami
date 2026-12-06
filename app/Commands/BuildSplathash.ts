import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { defineCommand, log } from '@stacksjs/cli'

/**
 * Copy the standalone SplatHash browser decoder from `ts-images/splathash` into `public/js`.
 *
 *   buddy build:splathash
 */
export default defineCommand((cli) => {
  cli
    .command('build:splathash', 'Copy the SplatHash decoder into public/js')
    .action(async () => {
      const from = Bun.resolveSync('ts-images/splathash', process.cwd())
      const outdir = join(process.cwd(), 'public/js')
      const target = join(outdir, 'splathash.js')

      mkdirSync(outdir, { recursive: true })
      copyFileSync(from, target)

      const bytes = Bun.file(target).size
      log.success(`Copied standalone SplatHash decoder into public/js/splathash.js (${(bytes / 1024).toFixed(1)}kb)`)
    })
})
