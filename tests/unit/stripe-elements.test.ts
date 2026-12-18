import { expect, test } from 'bun:test'
import { enterStripeField } from '../acceptance/stripe-elements'

test('verifies Stripe’s replacement textbox by its accessible name without typing twice', async () => {
  const actions: string[] = []
  const textbox = (id: number, name: string, value: string) => ({
    role: { value: 'textbox' }, name: { value: name }, backendDOMNodeId: id, value: { value },
  })
  const trees = [
    [textbox(1, 'Expiration (MM/YY)', '')],
    [textbox(1, 'Security code', ''), textbox(2, 'Expiration (MM/YY)', '')],
    [textbox(2, 'Expiration (MM/YY)', '12 / 34')],
  ]
  await enterStripeField({
    async send<T>(method: string) {
      if (method === 'Accessibility.getFullAXTree')
        return { nodes: trees.shift() ?? [] } as T
      actions.push(method)
      return {} as T
    },
  }, 'Expiration date', '1234')
  expect(trees).toHaveLength(0)
  expect(actions).toEqual(['DOM.focus', 'Input.insertText'])
})
