interface Activity {
  title?: string
  startTime?: number
  childActivities?: Activity[]
}

function category(title: string, bundleId: string) {
  if (title === `Wait for ${bundleId} to idle`)
    return 'app-idle'
  if (title.startsWith('Synthesize event'))
    return 'input-event'
  return /^(Tap|Type|Press|Swipe|Find|Checking|Waiting|Open|Get)\b/.exec(title)?.[1]?.toLowerCase() ?? 'other'
}

// XCTest records starts, not durations. Attribute a quiet interval to the last
// observed activity without treating it as proof that the activity blocked.
// Titles can contain typed credentials. Only the fixed categories leave here.
export function iosActivityGaps(report: { testRuns?: { activities?: Activity[] }[] } | null, bundleId: string) {
  const gaps: { startedAt: number, gapMs: number, operation: string, activity: string }[] = []
  for (const run of report?.testRuns ?? []) {
    const points: { startedAt: number, operation: string, activity: string }[] = []
    function visit(node: Activity, parent?: string) {
      const activity = category(node.title ?? '', bundleId)
      const operation = parent ?? activity
      if (typeof node.startTime === 'number' && Number.isFinite(node.startTime))
        points.push({ startedAt: Math.round(node.startTime * 1000), operation, activity })
      for (const child of node.childActivities ?? [])
        visit(child, operation)
    }
    for (const root of run.activities ?? [])
      visit(root)
    points.sort((a, b) => a.startedAt - b.startedAt)
    for (let index = 1; index < points.length; index++) {
      const point = points[index - 1]!
      const gapMs = points[index]!.startedAt - point.startedAt
      if (gapMs >= 1000)
        gaps.push({ ...point, gapMs })
    }
  }
  return gaps.sort((a, b) => b.gapMs - a.gapMs).slice(0, 10)
}

export async function readIosActivityGaps(resultPath: string, bundleId: string) {
  const child = Bun.spawn([
    'xcrun', 'xcresulttool', 'get', 'test-results', 'activities',
    '--path', resultPath, '--test-id', 'DriverTests/testScript()', '--compact',
  ], { stdout: 'pipe', stderr: 'ignore', signal: AbortSignal.timeout(30_000) })
  const [status, text] = await Promise.all([child.exited, new Response(child.stdout).text()])
  if (status !== 0)
    return null
  return iosActivityGaps(JSON.parse(text), bundleId)
}
