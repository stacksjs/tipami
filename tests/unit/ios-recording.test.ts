import { expect, test } from 'bun:test'
import { inspectRecording, recordingStopped } from '../acceptance/ios-recording'

const target = [34.0258, -118.4916] as const
const fix = { latitude: target[0], longitude: target[1], timestamp: 123456789, recordingId: 'sensitive' }
const active = JSON.stringify({ id: 'sensitive', active: true, paused: false, powerMode: 'standard' })

test('iOS courier evidence distinguishes partial, complete and late samples without exposing a recording', () => {
  const line = JSON.stringify(fix)
  const other = JSON.stringify({ ...fix, latitude: 34.0257 })
  const partial = inspectRecording(active, other + '\n' + line, target)
  expect(partial.fix).toBeUndefined()
  expect(partial.evidence).toEqual({ state: 'active', samples: 1, partial: true, matched: false })
  const complete = inspectRecording(active, other + '\n' + line + '\n', target)
  expect(complete.fix).toMatchObject(fix)
  expect(complete.evidence).toEqual({ state: 'active', samples: 2, partial: false, matched: true })
  expect(JSON.stringify(complete.evidence)).not.toMatch(/sensitive|34\.0258|118\.4916|123456789/)
})

test('courier traces distinguish missing files, paused recording, stopped recording and malformed records', () => {
  expect(inspectRecording(null, null, target).evidence).toMatchObject({ state: 'unavailable', samples: null })
  expect(inspectRecording('{"active":true,"paused":true}', '', target).evidence.state).toBe('paused')
  expect(inspectRecording('{"active":false}', '', target).evidence.state).toBe('stopped')
  expect(inspectRecording('invalid', '', target).evidence.state).toBe('invalid')
  expect(() => inspectRecording(active, 'sensitive\n', target)).toThrow(/^Invalid courier recording at line 1$/)
})

test('a stopped courier recorder must reject the new position even if it has not uploaded yet', () => {
  const stopped = '{"active":false}'
  const previous = JSON.stringify({ ...fix, latitude: 34.0257 }) + '\n'
  const newSample = JSON.stringify(fix) + '\n'
  expect(recordingStopped(inspectRecording(stopped, null, target).evidence)).toBe(true)
  expect(recordingStopped(inspectRecording(stopped, previous, target).evidence)).toBe(true)
  expect(recordingStopped(inspectRecording(stopped, newSample, target).evidence)).toBe(false)
  expect(recordingStopped(inspectRecording(stopped, '{"latitude":', target).evidence)).toBe(false)
  expect(recordingStopped(inspectRecording(active, previous, target).evidence)).toBe(false)
  expect(recordingStopped(inspectRecording(null, null, target).evidence)).toBe(false)
})
