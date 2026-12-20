import { defineCommand } from '@stacksjs/cli'
import { runSeedDemo } from '../Data/Seed'

/**
 * Seed the demo.
 *
 * `buddy seed` drives model factories, which is the right tool for volume and
 * the wrong one here: the point of this data is that a person chose it. The
 * businesses are real places, the menus read like menus, and the reviews were
 * written rather than generated. Faker would fill the same columns and
 * demonstrate nothing.
 *
 * The batches themselves live in `app/Data/Seed/`, outside `app/Commands/`,
 * because every file under this directory is loaded as a command.
 *
 * Deploys use --if-empty to initialize a fresh marketplace and apply new
 * demo batches once without rewriting earlier records.
 */
export default defineCommand((cli) => {
  cli
    .command('seed:demo', 'Load the curated Los Angeles and Nordrhein-Westfalen demo data')
    .option('--fresh', 'Delete existing demo rows first', { default: false })
    .option('--if-empty', 'Seed only a marketplace with no listings', { default: false })
    .action(async (options: { fresh?: boolean, ifEmpty?: boolean }) => {
      await runSeedDemo(options)
    })
})
