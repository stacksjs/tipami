import { strict as assert } from 'node:assert'
import { Cdp, click, waitFor, type LaunchedChrome } from '@stacksjs/testing/browser'

// Stripe owns the cross-origin frame. Use the accessible labels Chrome exposes
// and keyboard input so Stripe validates, tokenizes and confirms both cards.
export async function fillCard(browser: LaunchedChrome, receipt = '[data-share-receipt]', cardNumber = '4242424242424242') {
  const page = browser.cdp
  await waitFor(() => page.evaluate("!!document.querySelector('[data-payment-order] button.storefront-cta:enabled')"), 30_000)
  const { root } = await page.send('DOM.getDocument')
  const { nodeId } = await page.send('DOM.querySelector', {
    nodeId: root.nodeId, selector: '[data-card-element] iframe[title="Secure payment input frame"]',
  })
  const { node } = await page.send('DOM.describeNode', { nodeId })
  const targets = await (await fetch('http://127.0.0.1:' + browser.port + '/json/list')).json() as Array<{ id: string, url: string, webSocketDebuggerUrl: string }>
  const target = targets.find(t => t.id === node.frameId)
  assert(target && new URL(target.url).origin === 'https://js.stripe.com')
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve()
    socket.onerror = reject
  })
  const frame = new Cdp(socket)
  try {
    for (const [label, text] of [['Card number', cardNumber], ['Expiration date', '1234'], ['Security code', '123'], ['ZIP code', '90401']] as const) {
      // Stripe can replace the remaining fields after identifying the card.
      const { nodes } = await frame.send('Accessibility.getFullAXTree')
      const field = nodes.find((n: any) => n.role.value === 'textbox' && (n.name.value === label
        || (label === 'Expiration date' && n.name.value === 'Expiration (MM/YY)')))
      if (!field && label === 'ZIP code')
        continue
      assert(field, label)
      await frame.send('DOM.focus', { backendNodeId: field.backendDOMNodeId })
      await page.send('Input.insertText', { text })
      await waitFor(async () => {
        const tree = await frame.send('Accessibility.getFullAXTree')
        const input = tree.nodes.find((n: any) => n.backendDOMNodeId === field.backendDOMNodeId)
        return input?.value?.value?.replace(/\D/g, '') === text
      }, 3000, { label })
    }
  }
  finally {
    frame.disconnect()
  }
  console.log('Card fields validated')
  await click(page, '[data-payment-order] button.storefront-cta')
  await waitFor(() => page.evaluate(`!!document.querySelector('${receipt}')`), 30_000)
}
