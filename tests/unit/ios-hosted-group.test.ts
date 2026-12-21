import { expect, test } from 'bun:test'
import { coordinateHostPayment } from '../acceptance/ios-hosted-group'

test('the guest can watch the host pay while placement waits for the web receipt', async () => {
  const receipt = Promise.withResolvers<void>()
  const calls: string[] = []
  const host = coordinateHostPayment(async (name) => {
    calls.push(name)
    if (name === 'pay-web-host')
      await receipt.promise
  })
  await expect(host.verify('place-group')).rejects.toThrow('host payment')
  await host.verify('start-web-host')
  await expect(host.verify('start-web-host')).rejects.toThrow('already')
  const confirmation = host.verify('pay-web-host')
  await expect(host.verify('place-group')).rejects.toThrow('host payment')
  expect(calls).toEqual(['pay-web-host'])
  receipt.resolve()
  await confirmation
  await host.verify('place-group')
  expect(calls).toEqual(['pay-web-host', 'place-group'])
})

test('a failed host payment blocks placement even if the guest sees paid', async () => {
  const host = coordinateHostPayment(async () => { throw new Error('missing receipt') })
  await host.verify('start-web-host')
  await expect(host.verify('pay-web-host')).rejects.toThrow('missing receipt')
  await expect(host.verify('place-group')).rejects.toThrow('host payment')
  await host.drain()
})

test('split checkout waits for explicit kitchen release on the original pending ticket', async () => {
  const { waitForGroupSettlement } = await import('../acceptance/hosted-group')
  const orders = [
    { id: 1, status: 'PENDING', awaitingPayment: true, awaitingSettlement: false },
    { id: 1, status: 'PENDING', awaitingPayment: true, awaitingSettlement: true },
    { id: 1, status: 'PENDING', awaitingPayment: false, awaitingSettlement: true },
    { id: 2, status: 'PENDING', awaitingPayment: false, awaitingSettlement: false },
    { id: 1, status: 'CANCELLED', awaitingPayment: false, awaitingSettlement: false },
    { id: 1, status: 'PENDING', awaitingPayment: false, awaitingSettlement: false },
  ]
  await waitForGroupSettlement(1, async () => orders.shift())
  expect(orders).toHaveLength(0)
})
