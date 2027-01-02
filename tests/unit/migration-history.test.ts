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
  expect(history.digest('hex')).toBe('e4dbf669276d2d0aeb05c63a090a52af6dc4823149ba701211298f5cd44195c5')
})
