/**
 * Test Setup
 *
 * Runs before every test file. Sets environment variables that must
 * be present before any @stacksjs/* packages are evaluated, then
 * initialises the test environment.
 */

import { afterAll } from 'bun:test'
import { readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

// Env vars that config reads at module-evaluation time
if (!Bun.env.STRIPE_SECRET_KEY)
  Bun.env.STRIPE_SECRET_KEY = 'sk_test_fake_key_for_testing'

/*
 * Point the suite at a scratch database.
 *
 * `config/database.ts` reads `DB_DATABASE_PATH` when its module is evaluated,
 * which happens the first time anything imports `@stacksjs/database`. Set it
 * anywhere later and the value is read by nobody - so it is set here, in the
 * file bunfig preloads before any test file is even parsed.
 *
 * Without it a test that writes rows would write them into the database
 * `.env` names (`database/smakelo.sqlite`), which the dev server is serving
 * and the one `buddy seed:demo` fills. A suite that can quietly edit the
 * machine's real data is a suite nobody can run twice.
 *
 * Buddy uses `bun test --isolate`, which runs this preload for each test file
 * in the same process. Give each preload a fresh path so a new SQLite
 * connection cannot overwrite a database still open in an earlier isolate.
 * `refreshDatabase()` creates the database only when a test needs it.
 *
 * Assigned unconditionally, and this is the whole point of the line. Written
 * as `if (!Bun.env.DB_DATABASE_PATH)` it did nothing at all: `.env` sets
 * DB_DATABASE_PATH to the real database and the env plugin loads it before
 * this file, so the guard saw a value and left it - pointing the suite at
 * the development database, which `useDatabase()` then overwrote with an
 * empty schema and deleted. A test database is not a fallback for when one was
 * not configured; it is a replacement for whatever was.
 */
const TESTING_DIR = 'storage/framework/testing'
const testDatabase = `${TESTING_DIR}/test-${process.pid}-${crypto.randomUUID()}.sqlite`
Bun.env.DB_DATABASE_PATH = testDatabase

/*
 * And delete it when this runtime is done with it.
 *
 * Each one is a full copy of the schema, a few megabytes, and nothing removed
 * them: the directory grew by one per test file per run. A preload's
 * `afterAll` runs once the last test of its runtime has finished, under
 * `--isolate` after its one file and without it after the whole run, so the
 * connection the app holds is never pulled out from under a test that still
 * needs it. SQLite's journal files go with it.
 *
 * A run that is killed never gets there, so anything a run left behind that
 * has not been touched for a day goes at the start of the next one. A day and
 * not less: another suite on this machine may be running right now, and its
 * files are written to as it goes.
 */
afterAll(() => {
  for (const suffix of ['', '-wal', '-shm', '-journal'])
    rmSync(`${testDatabase}${suffix}`, { force: true })
})

const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000
try {
  for (const name of readdirSync(TESTING_DIR)) {
    if (!/^test-\d+-[\da-f-]+\.sqlite(?:-wal|-shm|-journal)?$/.test(name))
      continue
    const file = join(TESTING_DIR, name)
    if (Date.now() - statSync(file).mtimeMs > ABANDONED_AFTER_MS)
      rmSync(file, { force: true })
  }
}
catch (error) {
  // No directory yet: the first test that needs a database creates it.
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
    throw error
}

// The app suite resets its data between cases. Keep asynchronous telemetry
// writes outside that database lifecycle so a finished test cannot write into
// the next test's fixture. Query logging is covered by the framework tests.
Bun.env.DB_QUERY_LOGGING_ENABLED = 'false'

// Load framework modules only after the test database path is set. A static
// import can initialize the query builder before this preload assigns it.
const { applyRuntimeDirectoryEnv } = await import('@stacksjs/path')
const { setupTestEnvironment } = await import('@stacksjs/testing')

setupTestEnvironment()

// The suite does not go through the preloader, so point stx and ts-cloud at
// `storage/` here too. Without it a test that renders a template or touches a
// cloud helper would write to `.stx` / `.ts-cloud` in the project root.
applyRuntimeDirectoryEnv()

// `@stacksjs/stx`'s reactivity flushes effects through requestAnimationFrame,
// which Bun's non-DOM test runtime does not provide. It schedules through a
// NESTED rAF, so the inner callback lands well after the test that triggered
// it — any suite that installed the shim itself and tore it down afterwards
// left that callback calling a function that no longer existed, surfacing as
// "TypeError: requestAnimationFrame is not a function" between tests. That
// failed the run through bun's exit code while the summary still read 0 fail.
//
// Installed here instead: rAF never exists in this runtime, so there is
// nothing to restore and no window in which it can go missing. Guarded so a
// real DOM environment keeps its own implementation.
if (typeof globalThis.requestAnimationFrame !== 'function') {
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
    setTimeout(() => cb(Date.now()), 0) as unknown as number) as typeof requestAnimationFrame

  globalThis.cancelAnimationFrame = ((handle: number) =>
    clearTimeout(handle as unknown as ReturnType<typeof setTimeout>)) as typeof cancelAnimationFrame
}
