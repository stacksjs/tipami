/** Extract only process identity and exit codes. Descriptions and traces can contain private URLs. */
export function androidExitReasons(dump: string, packageName: string) {
  const records = dump.split(/^\s*ApplicationExitInfo #\d+:/m).slice(1)
  return records.flatMap((record) => {
    const pid = /^\s*(?:timestamp=[^\r\n]*?[ \t]+)?pid=(\d+)\b/m.exec(record)?.[1]
    const processLine = /^\s*process=([\w.]+(?::[\w.:]+)?)(?=\s|$)([^\r\n]*)/m.exec(record)
    const process = processLine?.[1]
    const reason = /\breason=(\d+ \([A-Z0-9_ ]+\))/.exec(processLine?.[2] ?? '')?.[1]
      ?? /^\s*reason=(\d+ \([A-Z0-9_ ]+\))(?=\s|$)/m.exec(record)?.[1]
    const subreason = /\bsubreason=(\d+ \([A-Z0-9_ ]+\))/.exec(processLine?.[2] ?? '')?.[1]
      ?? /^\s*subreason=(\d+ \([A-Z0-9_ ]+\))(?=\s|$)/m.exec(record)?.[1]
    const status = /\bstatus=(-?\d+)(?=\s|$)/.exec(processLine?.[2] ?? '')?.[1]
      ?? /^\s*(?:(?:reason|subreason)=\d+ \([A-Z0-9_ ]+\) +)*status=(-?\d+)(?=\s|$)/m.exec(record)?.[1]
    if (!pid || !process || process.split(':')[0] !== packageName || !reason)
      return []
    return [{ pid: Number(pid), process, reason, subreason, ...(status === undefined ? {} : { status: Number(status) }) }]
  }).slice(0, 12)
}
