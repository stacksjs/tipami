import { expect, test } from 'bun:test'
import { iosActivityGaps } from '../acceptance/ios-activity-gaps'

test('XCTest gaps use nested activity starts, keep operations separate and omit UI content', () => {
  const result = iosActivityGaps({ testRuns: [{ activities: [
    { title: 'Tap "private address"', startTime: 5, childActivities: [
      { title: 'Wait for org.tipami.app to idle', startTime: 5.125 },
      { title: 'Synthesize event', startTime: 65.25 },
    ] },
    { title: 'Type "private password"', startTime: 65.5 },
    { title: 'Wait for com.apple.springboard to idle', startTime: 71 },
    { title: 'Find "private address"', startTime: 75 },
  ] }, { activities: [{ title: 'Tap "other run"', startTime: 800 }] }] }, 'org.tipami.app')
  expect(result).toEqual([
    { startedAt: 5125, gapMs: 60125, operation: 'tap', activity: 'app-idle' },
    { startedAt: 65500, gapMs: 5500, operation: 'type', activity: 'type' },
    { startedAt: 71000, gapMs: 4000, operation: 'other', activity: 'other' },
  ])
})

test('missing activities cannot create timings and reports retain the longest gaps', () => {
  expect(iosActivityGaps(null, 'org.tipami.app')).toEqual([])
  const activities = Array.from({ length: 26 }, (_, i) => ({ startTime: i * i, title: 'Find "private field"' }))
  const result = iosActivityGaps({ testRuns: [{ activities }] }, 'org.tipami.app')
  expect(result).toHaveLength(10)
  expect(result[0]).toEqual({ startedAt: 576000, gapMs: 49000, operation: 'find', activity: 'find' })
})
