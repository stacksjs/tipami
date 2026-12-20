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
  expect(history.digest('hex')).toBe('ba8e7157684a88f6a3ef0fa3bef9b86faa9ac3fb09f27ee8917065683a8f044e')
})
