/**
 * Run the test suite with line coverage, and hold the money code to it.
 *
 *   bun scripts/test-coverage.ts             run every test, then check the baseline
 *   bun scripts/test-coverage.ts --update    run every test, then record the baseline
 *   bun scripts/test-coverage.ts <paths>...  run only these tests, and check nothing
 *   bun scripts/test-coverage.ts --update <paths>...
 *                                            record what these tests cover, only
 *                                            where it adds to the baseline
 *
 * The tests run exactly as `buddy test` runs them (`bun test --isolate
 * --timeout 30000`, in batches of BUDDY_TEST_BATCH_FILES or 100 files), with
 * Bun's lcov reporter on. The batches' reports are merged.
 *
 * The baseline, tests/coverage-baseline.json, is a ratchet like the lint
 * baselines in config/lint.ts: for every file under the directories in
 * RATCHETED, the share of its lines the suite runs. A file whose share falls
 * below its recorded one fails the run, and so does a recorded file that no
 * test loads any more. A file that is new, or covered better than recorded, is
 * reported, to be recorded with --update. It is per file rather than per
 * directory so the check cannot pass because one file improved while another
 * lost its tests.
 *
 * Bun's line counts change between releases (1.4.3 and 1.4.4 count most of
 * these files differently), so the baseline names the Bun that recorded it,
 * and a run on another Bun compares nothing: it warns, and prints the
 * baseline it would record. With COVERAGE_BASELINE_OUT set, a full run also
 * writes that baseline there, which CI uploads, so a Bun upgrade is
 * re-recorded by committing the file from its run.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import process from 'node:process'

/** Where a payment, a refund, a bill, a payout or store credit is worked out. */
const moneyDomains = ['Payment', 'Order', 'Money', 'Csa', 'Dine', 'Loyalty', 'Courier'] as const
export const RATCHETED = moneyDomains.flatMap(domain => [`app/Actions/${domain}`, `app/Queries/${domain}`])

const root = resolve(import.meta.dir, '..')
export const BASELINE_PATH = join(root, 'tests/coverage-baseline.json')

/** Line hits per line number, per source file (relative to the repository). */
export type Coverage = Map<string, Map<number, number>>

export interface FileCoverage { covered: number, lines: number }
export type Baseline = Record<string, FileCoverage>
export interface RecordedBaseline { bun: string, files: Baseline }

/** Read an lcov report's line records (`SF:` / `DA:`), keyed by path relative to `base`. */
export function parseLcov(text: string, base: string): Coverage {
  const coverage: Coverage = new Map()
  let current: Map<number, number> | undefined
  for (const line of text.split('\n')) {
    if (line.startsWith('SF:')) {
      const file = relative(base, resolve(base, line.slice(3).trim())).split('\\').join('/')
      current = coverage.get(file) ?? new Map()
      coverage.set(file, current)
    }
    else if (line.startsWith('DA:') && current) {
      const match = /^DA:(\d+),(\d+)/.exec(line)
      if (match?.[1] && match[2]) {
        const number = Number(match[1])
        current.set(number, (current.get(number) ?? 0) + Number(match[2]))
      }
    }
    else if (line.startsWith('end_of_record')) {
      current = undefined
    }
  }
  return coverage
}

/** Add `from` into `into`: a line run in either batch is run. */
export function mergeCoverage(into: Coverage, from: Coverage): Coverage {
  for (const [file, lines] of from) {
    const merged = into.get(file) ?? new Map<number, number>()
    for (const [number, hits] of lines)
      merged.set(number, (merged.get(number) ?? 0) + hits)
    into.set(file, merged)
  }
  return into
}

export function ratchetedFile(file: string): boolean {
  return RATCHETED.some(directory => file.startsWith(`${directory}/`))
}

/** The ratcheted files' covered and total line counts. */
export function summarize(coverage: Coverage): Baseline {
  const summary: Baseline = {}
  for (const [file, lines] of [...coverage].sort(([a], [b]) => a.localeCompare(b))) {
    if (!ratchetedFile(file))
      continue
    summary[file] = { covered: [...lines.values()].filter(hits => hits > 0).length, lines: lines.size }
  }
  return summary
}

/** Percent of lines covered, to two decimals, which is what the ratchet compares. */
export function percent({ covered, lines }: FileCoverage): number {
  return lines === 0 ? 100 : Math.floor((covered / lines) * 10000) / 100
}

export interface Comparison {
  /** Recorded files now covered less, or loaded by no test. */
  failures: string[]
  /** New files, and files covered better than recorded. */
  unrecorded: string[]
}

/**
 * Compare a run with the baseline. `exists` says whether a recorded file is
 * still in the repository: a deleted file is not a lost test.
 */
export function compare(current: Baseline, baseline: Baseline, exists: (file: string) => boolean): Comparison {
  const failures: string[] = []
  const unrecorded: string[] = []
  for (const [file, recorded] of Object.entries(baseline)) {
    const now = current[file]
    if (!now) {
      if (exists(file))
        failures.push(`${file}: no test loads it any more (recorded ${percent(recorded)}%)`)
      continue
    }
    if (percent(now) < percent(recorded))
      failures.push(`${file}: ${percent(now)}% of lines covered, recorded ${percent(recorded)}%`)
    else if (percent(now) > percent(recorded))
      unrecorded.push(`${file}: ${percent(now)}%, recorded ${percent(recorded)}%`)
  }
  for (const [file, now] of Object.entries(current)) {
    if (!baseline[file])
      unrecorded.push(`${file}: ${percent(now)}%, not recorded yet`)
  }
  return { failures, unrecorded }
}

/** The baseline with every file `current` covers better put in, sorted by path. */
export function raise(baseline: Baseline, current: Baseline): Baseline {
  const merged: Baseline = { ...baseline }
  for (const [file, now] of Object.entries(current)) {
    const recorded = merged[file]
    if (!recorded || percent(now) > percent(recorded))
      merged[file] = now
  }
  return Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)))
}

/** One file per line, so a diff of the baseline reads as a list of files. */
export function formatBaseline({ bun, files }: RecordedBaseline): string {
  const lines = Object.entries(files).map(([file, { covered, lines }]) => `    ${JSON.stringify(file)}: { "covered": ${covered}, "lines": ${lines} }`)
  return `{\n  "bun": ${JSON.stringify(bun)},\n  "files": {\n${lines.join(',\n')}\n  }\n}\n`
}

export function readBaseline(path = BASELINE_PATH): RecordedBaseline | undefined {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as RecordedBaseline : undefined
}

function directoryTotals(summary: Baseline): string[] {
  return RATCHETED.map((directory) => {
    const files = Object.entries(summary).filter(([file]) => file.startsWith(`${directory}/`))
    if (files.length === 0)
      return `${directory}: no test loaded any of its files`
    const total = files.reduce((sum, [, file]) => ({ covered: sum.covered + file.covered, lines: sum.lines + file.lines }), { covered: 0, lines: 0 })
    return `${directory}: ${percent(total)}% of ${total.lines} lines in ${files.length} loaded files`
  })
}

const testFile = new Bun.Glob('**/*.{test,spec}.{js,jsx,ts,tsx,mjs,mts,cjs,cts}')

/** The test files `buddy test` runs: everything under tests/, or the named files and directories. */
function testFiles(paths: string[]): string[] {
  if (paths.length === 0)
    return [...testFile.scanSync({ cwd: join(root, 'tests'), onlyFiles: true })].map(file => `./tests/${file}`).sort()
  return paths.flatMap((path) => {
    const absolute = resolve(root, path)
    const rel = relative(root, absolute).split('\\').join('/')
    if (existsSync(absolute) && !testFile.match(rel))
      return [...testFile.scanSync({ cwd: absolute, onlyFiles: true })].map(file => `./${rel}/${file}`)
    return [`./${rel}`]
  }).sort()
}

function batchSize(): number {
  const named = process.env.BUDDY_TEST_BATCH_FILES?.trim()
  if (!named)
    return 100
  if (named === 'off' || named === '0')
    return Number.POSITIVE_INFINITY
  const size = Number(named)
  if (!Number.isInteger(size) || size < 0)
    throw new Error(`BUDDY_TEST_BATCH_FILES must be a whole number of files, or \`off\`. Got: ${named}`)
  return size
}

async function runBatch(files: string[], coverageDir: string): Promise<number> {
  const child = Bun.spawn(
    [process.execPath, 'test', '--isolate', '--timeout', '30000', '--coverage', '--coverage-reporter=lcov', `--coverage-dir=${coverageDir}`, ...files],
    { cwd: root, stdio: ['inherit', 'inherit', 'inherit'], detached: true },
  )
  const stop = () => {
    try {
      process.kill(-child.pid, 'SIGTERM')
    }
    catch {}
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    return await child.exited
  }
  finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    // The tests' own servers and browsers, if any outlived them.
    try {
      process.kill(-child.pid, 'SIGKILL')
    }
    catch {}
  }
}

async function main(args: string[]): Promise<number> {
  const update = args.includes('--update')
  const paths = args.filter(arg => arg !== '--update')

  const files = testFiles(paths)
  const size = batchSize()
  const scratch = mkdtempSync(join(tmpdir(), 'tipami-coverage-'))
  const coverage: Coverage = new Map()
  let failed = 0
  try {
    for (let at = 0, batch = 0; at < files.length; at += size, batch++) {
      const slice = files.slice(at, at + size)
      if (files.length > size)
        console.log(`Tests ${batch + 1}/${Math.ceil(files.length / size)}: ${slice.length} file(s)`)
      const dir = join(scratch, String(batch))
      const code = await runBatch(slice, dir)
      if (code !== 0 && failed === 0)
        failed = code || 1
      const report = join(dir, 'lcov.info')
      if (existsSync(report))
        mergeCoverage(coverage, parseLcov(readFileSync(report, 'utf8'), root))
    }
  }
  finally {
    rmSync(scratch, { recursive: true, force: true })
  }

  if (failed !== 0) {
    console.error('Tests failed; coverage is not checked.')
    return failed
  }

  const current = summarize(coverage)
  console.log(`\nLine coverage\n${directoryTotals(current).map(line => `  ${line}`).join('\n')}`)

  const baseline = readBaseline()
  const sameBun = baseline?.bun === Bun.version
  const measured = formatBaseline({ bun: Bun.version, files: current })
  if (paths.length === 0 && process.env.COVERAGE_BASELINE_OUT)
    writeFileSync(process.env.COVERAGE_BASELINE_OUT, measured)

  if (update) {
    // Some of the tests say nothing about the files they did not load, so
    // they can only add to what the whole suite recorded.
    const files = paths.length > 0 && baseline && sameBun ? raise(baseline.files, current) : current
    writeFileSync(BASELINE_PATH, formatBaseline({ bun: Bun.version, files }))
    console.log(`Recorded ${Object.keys(files).length} files under Bun ${Bun.version} in ${relative(root, BASELINE_PATH)}.`)
    return 0
  }
  if (paths.length > 0)
    return 0

  if (!baseline || !sameBun) {
    const why = baseline ? `was recorded under Bun ${baseline.bun}, and Bun ${Bun.version} counts lines differently` : 'does not exist'
    const prefix = process.env.GITHUB_ACTIONS ? '::warning::' : ''
    console.log(`\n${prefix}${relative(root, BASELINE_PATH)} ${why}, so coverage was not compared. Record it with \`bun run test:coverage --update\` under Bun ${Bun.version}, or commit this:`)
    console.log(measured)
    return 0
  }

  const { failures, unrecorded } = compare(current, baseline.files, file => existsSync(join(root, file)))
  if (unrecorded.length > 0)
    console.log(`\nNot in ${relative(root, BASELINE_PATH)} yet (record with \`bun run test:coverage --update\`):\n${unrecorded.map(line => `  ${line}`).join('\n')}`)
  if (failures.length > 0) {
    console.error(`\nCoverage fell below ${relative(root, BASELINE_PATH)}:\n${failures.map(line => `  ${line}`).join('\n')}`)
    return 1
  }
  console.log('\nNo ratcheted file lost coverage.')
  return 0
}

if (import.meta.main)
  process.exit(await main(process.argv.slice(2)))

