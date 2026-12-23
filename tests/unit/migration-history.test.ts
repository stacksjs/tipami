import { expect, test } from 'bun:test'
import config from '../../config/code-style'

test('the pre-upgrade schema history stays identical on existing and fresh installs', async () => {
  const rule = config.pluginRules?.['pickier/no-handrolled-migrations']
  if (!Array.isArray(rule) || rule[0] !== 'error')
    throw new Error('New schema migrations must come from models')

  const names: string[] = rule[1].allow
  const history = new Bun.CryptoHasher('sha256')
  for (const name of [...names].sort()) {
    history.update(name).update('\0')
    history.update(await Bun.file(new URL(`../../database/migrations/${name}`, import.meta.url)).bytes()).update('\0')
  }
  // The migration ledger only records filenames. An edit would silently
  // change fresh databases while deployed databases kept the original schema.
  expect(history.digest('hex')).toBe('dd99e0a6f6120e482bf28840a3141b82fbeb71248bcf674428f8028492456c51')
})
