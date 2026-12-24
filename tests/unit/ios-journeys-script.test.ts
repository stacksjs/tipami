import { afterEach, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let dir = ''
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function command(path: string, body: string) {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`)
  chmodSync(path, 0o755)
}

/** The script with the Mac, the servers and the device driver replaced by recorders. */
function run(journeys: string[], failing = 'none') {
  dir = mkdtempSync(join(tmpdir(), 'ios-journeys-'))
  mkdirSync(join(dir, 'bin'))
  mkdirSync(join(dir, 'scripts'))
  copyFileSync('scripts/ios-journeys.sh', join(dir, 'scripts/ios-journeys.sh'))
  command(join(dir, 'bin/xcrun'), `
case "$2" in
  list) echo '{"runtimes":[{"identifier":"com.apple.CoreSimulator.SimRuntime.iOS-18-2","version":"18.2","isAvailable":true},{"identifier":"com.apple.CoreSimulator.SimRuntime.iOS-18-10","version":"18.10","isAvailable":true}]}' ;;
  create) echo "create $5" >> calls; echo "sim-$(grep -c '^create' calls)" ;;
  delete) echo "delete $3" >> calls ;;
esac`)
  command(join(dir, 'buddy'), '[ "$1" != migrate ] || { [ ! -e "$DB_DATABASE_PATH" ] && echo "empty database" >> calls; touch "$DB_DATABASE_PATH"; }')
  command(join(dir, 'scripts/acceptance-stack.sh'), 'echo "stack $1" >> calls')
  command(join(dir, 'bin/bun'), `
case "$1" in
  *ios-server-timing.ts) exec sleep 30 ;;
  *) echo "journey $TIPAMI_IOS_TEST_JOURNEY [$TIPAMI_IOS_TEST_LOCALE] $TIPAMI_IOS_TEST_DEVICE \${STRIPE_SECRET_KEY:-no-stripe} $4" >> calls
     [ "$TIPAMI_IOS_TEST_JOURNEY" != ${failing} ] ;;
esac`)
  const result = Bun.spawnSync(['bash', 'scripts/ios-journeys.sh', 'Tipami.app', 'logs', ...journeys], {
    cwd: dir,
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      APP_URL: 'http://127.0.0.1:1', PORT: '1', PORT_API: '2', DB_DATABASE_PATH: join(dir, 'test.sqlite'),
    },
  })
  return { exitCode: result.exitCode, output: result.stdout.toString() + result.stderr.toString(), calls: readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') }
}

test('every iOS journey gets its own simulator, database and servers', () => {
  const { exitCode, calls, output } = run(['buyer', 'courier:de'])
  expect(output).not.toContain('::error::')
  expect(exitCode).toBe(0)
  expect(calls).toEqual([
    'empty database', 'create com.apple.CoreSimulator.SimRuntime.iOS-18-10', 'stack start',
    'journey buyer [] sim-1 no-stripe logs/buyer', 'stack stop', 'delete sim-1',
    'empty database', 'create com.apple.CoreSimulator.SimRuntime.iOS-18-10', 'stack start',
    'journey courier [de] sim-2 no-stripe logs/courier-de', 'stack stop', 'delete sim-2',
  ])
  expect(existsSync(join(dir, 'logs/courier-de/migrate.log'))).toBe(true)
})

test('a failed iOS journey is cleaned up, reported and does not stop the next', () => {
  const { exitCode, calls, output } = run(['referral', 'offline'], 'referral')
  expect(exitCode).toBe(1)
  expect(output).toContain('Failed: referral')
  expect(calls.filter(call => call.startsWith('journey'))).toEqual([
    'journey referral [] sim-1 sk_test_wallet_acceptance_fixture logs/referral',
    'journey offline [] sim-2 no-stripe logs/offline',
  ])
  expect(calls.filter(call => call.startsWith('delete'))).toEqual(['delete sim-1', 'delete sim-2'])
})
