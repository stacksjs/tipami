import { expect, test } from 'bun:test'
import { androidExitReasons } from '../acceptance/android-exit-reasons'

test('buyer failure diagnostics isolate Android exit codes from other apps and private details', () => {
  const reasons = androidExitReasons(`
  ApplicationExitInfo #0:
    timestamp=2026-12-21 02:18:00.000 pid=123 realUid=10154
    process=org.tipami.app reason=4 (APP CRASH) subreason=0 (UNKNOWN) status=1
    description=https://example.invalid/track?code=private
  ApplicationExitInfo #1:
    pid=456
    process=org.tipami.app
    reason=3 (LOW MEMORY)
    status=9
  ApplicationExitInfo #2:
    pid=789
    process=org.tipami.app.other reason=1 (EXIT SELF)
  ApplicationExitInfo #3:
    pid=790
    process=com.android.chrome reason=2 (SIGNALED)
  ApplicationExitInfo #4:
    pid=791
    process=org.tipami.app
    description=reason=2 (SIGNALED)
  `, 'org.tipami.app')
  expect(reasons).toEqual([
    { pid: 123, process: 'org.tipami.app', reason: '4 (APP CRASH)', subreason: '0 (UNKNOWN)', status: 1 },
    { pid: 456, process: 'org.tipami.app', reason: '3 (LOW MEMORY)', subreason: undefined, status: 9 },
  ])
})
