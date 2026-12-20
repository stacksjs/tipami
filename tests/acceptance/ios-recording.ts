import type { CourierFix } from '../../resources/functions/courier-recording'

function recordingState(source: string | null) {
  if (source === null)
    return 'unavailable'
  try {
    const value = JSON.parse(source)
    if (value?.active === false)
      return 'stopped'
    if (value?.active === true && typeof value.paused === 'boolean')
      return value.paused ? 'paused' : 'active'
  }
  catch {}
  return 'invalid'
}

// Only evidence goes into CI artifacts. The position stays in memory for the
// independent assertion against the courier's assigned route.
export function inspectRecording(state: string | null, archive: string | null, target: readonly [number, number]) {
  const lines = archive?.split('\n') ?? []
  // An append can be in progress. A record is committed by its newline.
  const partial = Boolean(lines.pop())
  const samples = lines.filter(Boolean).map((line, index) => {
    try {
      const fix = JSON.parse(line) as CourierFix
      if (Number.isFinite(fix.latitude) && Number.isFinite(fix.longitude) && Number.isFinite(fix.timestamp))
        return fix
    }
    catch {}
    throw new Error(`Invalid courier recording at line ${index + 1}`)
  })
  const fix = samples.find(sample => Math.abs(sample.latitude - target[0]) < 0.00002 && Math.abs(sample.longitude - target[1]) < 0.00002)
  return {
    fix,
    evidence: {
      state: recordingState(state),
      samples: archive === null ? null : samples.length,
      partial,
      matched: Boolean(fix),
    },
  }
}

/** The archive may have been cleared after acknowledgement or still hold earlier positions. */
export function recordingStopped(evidence: ReturnType<typeof inspectRecording>['evidence']): boolean {
  return evidence.state === 'stopped' && !evidence.partial && !evidence.matched
}
