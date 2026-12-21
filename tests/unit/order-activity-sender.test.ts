import type { OrderActivityUpdate } from '../../app/Actions/Order/activity-push'
import type { LiveActivityDelivery } from '../../app/Actions/Order/activity-sender'
import { describe, expect, test } from 'bun:test'
import { activitySenderFor, sendToApple } from '../../app/Actions/Order/activity-sender'

/*
 * The last step of a Live Activity update: what Apple is handed for one
 * token, and what its answer means for that token. The delivery is handed in,
 * so these tests hand in one that writes down what it was given and answers
 * as Apple would.
 */

const token = 'ab'.repeat(80)
const at = Date.UTC(2026, 11, 14, 18, 30)

function update(overrides: Partial<OrderActivityUpdate> = {}): OrderActivityUpdate {
  return {
    event: 'update',
    state: { status: 'On the way', detail: 'Arriving in about 10 min', steps: 4, step: 3 },
    staleAt: at + 15 * 60_000,
    dismissAt: null,
    at,
    urgent: true,
    ...overrides,
  }
}

function apple(answer: { success: boolean, status: number, reason?: string } | null) {
  const handed: Array<{ to: unknown, update: Parameters<LiveActivityDelivery>[1] }> = []
  const deliver: LiveActivityDelivery = async (to, sent) => {
    handed.push({ to, update: sent })
    return answer
      ? { success: answer.success, provider: 'apns', data: { results: [answer] } } as never
      : { success: false, provider: 'apns', message: 'APNs requires teamId, keyId, privateKey and topic' } as never
  }
  return { handed, send: activitySenderFor(deliver) }
}

describe('handing an order update to Apple', () => {
  test('the state becomes the content state Craft decodes, and the times become dates', async () => {
    const { handed, send } = apple({ success: true, status: 200 })

    await send(token, update())

    expect(handed).toHaveLength(1)
    expect(handed[0]!.to).toBe(token)
    const sent = handed[0]!.update
    expect(sent.event).toBe('update')
    // Craft's widget needs every numeric field present, and no distance shown when none was given.
    expect(sent.contentState).toEqual({
      status: 'On the way',
      detail: 'Arriving in about 10 min',
      steps: 4,
      step: 3,
      distanceMeters: 0,
      durationSeconds: 0,
      progress: 0,
      showsDistance: false,
    })
    expect(sent.timestamp).toEqual(new Date(at))
    expect(sent.staleDate).toEqual(new Date(at + 15 * 60_000))
    expect('dismissalDate' in sent).toBe(false)
    expect(sent.priority).toBe('high')
  })

  test('a state that only counted down goes at normal priority, and an end says when to leave the lock screen', async () => {
    const { handed, send } = apple({ success: true, status: 200 })

    await send(token, update({ event: 'end', urgent: false, staleAt: null, dismissAt: at + 60 * 60_000 }))

    const sent = handed[0]!.update
    expect(sent.event).toBe('end')
    expect(sent.priority).toBe('normal')
    expect('staleDate' in sent).toBe(false)
    expect(sent.dismissalDate).toEqual(new Date(at + 60 * 60_000))
  })

  test('an accepted update is delivered and the token is kept', async () => {
    expect(await apple({ success: true, status: 200 }).send(token, update())).toEqual({ gone: false, delivered: true })
  })

  test.each([
    [{ success: false, status: 410, reason: 'Unregistered' }],
    [{ success: false, status: 400, reason: 'BadDeviceToken' }],
    [{ success: false, status: 400, reason: 'ExpiredToken' }],
  ])('an activity Apple no longer knows is gone, so its token is forgotten (%o)', async (answer) => {
    expect(await apple(answer).send(token, update())).toEqual({ gone: true, delivered: false })
  })

  test('a refusal that is not about the token keeps it, and the phone is still owed the state', async () => {
    expect(await apple({ success: false, status: 429, reason: 'TooManyRequests' }).send(token, update())).toEqual({ gone: false, delivered: false })
  })

  test('with no answer at all (no credentials), nothing is forgotten and nothing counts as delivered', async () => {
    expect(await apple(null).send(token, update())).toEqual({ gone: false, delivered: false })
  })

  test('the app\'s own sender refuses something that is not a Live Activity token without reaching Apple', async () => {
    expect(await sendToApple('not-a-push-token', update())).toEqual({ gone: false, delivered: false })
  })

  test('a state with no status is not sent at all', async () => {
    const { handed, send } = apple({ success: true, status: 200 })

    await expect(send(token, update({ state: { status: ' ', steps: 4, step: 1 } }))).rejects.toThrow()
    expect(handed).toHaveLength(0)
  })
})
