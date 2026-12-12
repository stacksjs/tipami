export function readAndroidAnrEvents(log: string) {
  // Android's am_anr event contains user, pid, process, flags, and reason.
  const entries = log.matchAll(/^[ \t]*(\d+\.\d+)[ \t]+[^\r\n]*\bam_anr\s*:\s*\[\s*\d+,\s*(\d+),\s*([\w.$:-]+)\s*,([^\r\n]*)/gm)
  return Array.from(entries, ([, time, pid, processName, details]) => ({
    timestamp: Number(time),
    pid: Number(pid),
    processName,
    reason: details.match(/^[^,]*,([^\r\n]*)\][ \t]*$/)?.[1]?.trim() || null,
  }))
}

export function readAndroidAnrStacks(traces: string, event: ReturnType<typeof readAndroidAnrEvents>[number]) {
  const process = traces.split(/(?=^----- pid \d+ at )/m).find((section) => {
    const pid = section.match(/^----- pid (\d+) at /)?.[1]
    const name = section.match(/^Cmd line: ([\w.$:-]+)\s*$/m)?.[1]
    return Number(pid) === event.pid && name === event.processName
  })
  const threads = process?.split(/(?=^"[^"\r\n]+" )/m) ?? []
  function frames(name: string) {
    const thread = threads.find(section => section.startsWith(`"${name}" `))
    return thread?.split(/\r?\n/).map(line => line.trim()).filter(line =>
      /^at [\w.$<>]+\([\w.$: -]+\)$/.test(line)
      || /^native: #\d+ pc [0-9a-f]+ +[\w./@+-]+(?: \([\w.:@$~<>,*&+ -]+\+\d+\))?(?: \(BuildId: [0-9a-f]+\))?$/.test(line),
    ) ?? []
  }
  return { mainStack: frames('main'), renderStack: frames('RenderThread') }
}

export async function collectAndroidAnr(adb: (...args: string[]) => Promise<string>, nodes: Record<string, string>[]) {
  const dialogVisible = nodes.some(node => node.package === 'android' && node['resource-id'] === 'android:id/aerr_wait')
  const events = await adb('logcat', '-d', '-b', 'events', '-v', 'epoch', '-s', 'am_anr').then(readAndroidAnrEvents).catch(() => [])
  const latestEvent = events.at(-1)
  if (!latestEvent && !dialogVisible)
    return

  const traces = latestEvent ? await adb('shell', 'dumpsys', '-t', '15', 'activity', 'lastanr-traces').catch(() => '') : ''
  const stacks = latestEvent ? readAndroidAnrStacks(traces, latestEvent) : { mainStack: [], renderStack: [] }
  return { dialogVisible, events, ...stacks }
}
