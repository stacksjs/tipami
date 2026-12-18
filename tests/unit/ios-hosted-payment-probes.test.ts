import { describe, expect, it } from 'bun:test'
import {
  createHostedPaymentHandoffTracker,
  probeHostedPaymentAvailability,
  probeHostedPaymentEndpoint,
} from '../acceptance/ios-hosted-payment-probes'
import { reportPaymentAccessibility } from '../acceptance/ios-payment-accessibility'

describe('iOS hosted Safari timeout diagnostics (#330)', () => {
  it('separates Safari server timeout errors from empty WebViews and missing card fields (#159)', () => {
    const safariTimeoutTree = `
      Window (Main), 0x0
        Button, 0x1, {{16, 85}, {44, 44}}, identifier: 'Close'
        WebView, 0x2, value: 'https://tipami.org/payment/native?grant=secret-grant-token-123'
          StaticText, 0x3, label: 'Safari can’t open the page'
          StaticText, 0x4, label: 'Safari can’t open the page because the server where this page is located isn’t responding.'
          StaticText, 0x5, label: 'The server stopped responding.'
    `
    const timeoutReport = reportPaymentAccessibility(safariTimeoutTree)
    expect(timeoutReport.surfaceState).toBe('safari-server-error')
    expect(timeoutReport.safariErrorIndicators.cannotOpenPage).toBe(true)
    expect(timeoutReport.safariErrorIndicators.serverStoppedResponding).toBe(true)
    expect(JSON.stringify(timeoutReport)).not.toContain('secret-grant-token-123')
    expect(JSON.stringify(timeoutReport)).not.toContain('/payment/native')

    const emptyWebViewsTree = `
      Window (Main), 0x0
        Button, 0x1, {{16, 85}, {44, 44}}, identifier: 'Close'
        WebView, 0x2
          WebView, 0x3
            WebView, 0x4
    `
    const emptyReport = reportPaymentAccessibility(emptyWebViewsTree)
    expect(emptyReport.webViewCount).toBe(3)
    expect(emptyReport.surfaceState).toBe('webview-empty-before-labels')
    expect(Object.values(emptyReport.safariErrorIndicators).every(flag => !flag)).toBe(true)

    const loadingWebViewTree = `
      Window (Main), 0x0
        ProgressIndicator, 0x1
        WebView, 0x2
    `
    expect(reportPaymentAccessibility(loadingWebViewTree).surfaceState).toBe('webview-loading-before-labels')

    const missingCardFieldsTree = `
      Window (Main), 0x0
        WebView, 0x2
          StaticText, 0x3, label: 'Stripe test mode'
          Button, 0x4, label: 'Pay in test mode'
    `
    expect(reportPaymentAccessibility(missingCardFieldsTree).surfaceState).toBe('card-fields-missing')

    const readyCardFieldsTree = `
      Window (Main), 0x0
        WebView, 0x2
          StaticText, 0x3, label: 'Stripe test mode'
          StaticText, 0x4, label: 'Card number'
    `
    expect(reportPaymentAccessibility(readyCardFieldsTree).surfaceState).toBe('card-fields-ready')
  })

  it('probes grant-free edge/origin payment endpoints without sending credentials or logging URLs', async () => {
    const seen: Array<{ pathname: string, search: string, cookie: string | null, auth: string | null }> = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        seen.push({
          pathname: url.pathname,
          search: url.search,
          cookie: request.headers.get('cookie'),
          auth: request.headers.get('authorization'),
        })
        if (url.pathname === '/payment/native') {
          return new Response('<html>payment shell</html>', {
            status: 200,
            headers: {
              'cf-ray': '9123abcd4567ef89-FRA',
              'cf-cache-status': 'DYNAMIC',
              'server-timing': 'origin;dur=42',
            },
          })
        }
        return new Response(JSON.stringify({ data: { sandbox: true } }), {
          status: 502,
          headers: {
            'cf-ray': '9123abcd4567ef90-FRA',
            'cf-cache-status': 'BYPASS',
          },
        })
      },
    })

    try {
      const results = await probeHostedPaymentAvailability(server.url.origin)
      expect(seen).toEqual([
        { pathname: '/payment/native', search: '', cookie: null, auth: null },
        { pathname: '/api/payment/notice', search: '', cookie: null, auth: null },
      ])

      const shell = results.find(r => r.target === 'edge-payment-shell')
      const notice = results.find(r => r.target === 'edge-payment-notice')
      expect(shell?.status).toBe(200)
      expect(shell?.ok).toBe(true)
      expect(shell?.contentBytes).toBeGreaterThan(0)
      expect(shell?.cfRay).toBe('9123abcd4567ef89-FRA')
      expect(shell?.cfCacheStatus).toBe('DYNAMIC')
      expect(shell?.serverTiming).toBe('origin;dur=42')
      expect(shell?.errorKind).toBeNull()

      expect(notice?.status).toBe(502)
      expect(notice?.ok).toBe(false)
      expect(notice?.cfCacheStatus).toBe('BYPASS')

      const serialized = JSON.stringify(results)
      expect(serialized).not.toContain('http://')
      expect(serialized).not.toContain('https://')
      expect(serialized).not.toContain('/payment/native')
    }
    finally {
      server.stop(true)
    }
  })

  it('classifies timed-out availability probes cleanly', async () => {
    const timeoutFetch = (async () => {
      const err = new Error('The operation timed out')
      err.name = 'TimeoutError'
      throw err
    }) as unknown as typeof fetch

    const result = await probeHostedPaymentEndpoint('https://tipami.org', 'edge-payment-shell', timeoutFetch, 50)
    expect(result.status).toBeNull()
    expect(result.ok).toBe(false)
    expect(result.errorKind).toBe('timeout')
    expect(JSON.stringify(result)).not.toContain('tipami.org')
  })

  it('correlates Safari handoff timings, Continue probes, and failure-time probes across stages', async () => {
    let clock = 1000
    let probeCall = 0
    const tracker = createHostedPaymentHandoffTracker({
      origin: 'https://tipami.org',
      stages: ['initial', 'retried-order'],
      now: () => clock,
      isoNow: () => `2026-12-17T12:00:${String(Math.floor(clock / 1000)).padStart(2, '0')}.000Z`,
      probe: async () => {
        probeCall++
        return [{
          at: '2026-12-17T12:00:01.000Z',
          target: 'edge-payment-shell',
          status: probeCall === 3 ? 504 : 200,
          ok: probeCall !== 3,
          ttfbMs: probeCall === 3 ? 15000 : 120,
          totalMs: probeCall === 3 ? 15000 : 140,
          contentBytes: probeCall === 3 ? 0 : 1200,
          cfRay: '9123abcd4567ef89-SJC',
          cfCacheStatus: 'DYNAMIC',
          serverTiming: null,
          errorKind: null,
        }]
      },
    })

    // First handoff succeeds cleanly
    tracker.observeNote('systemtap Continue: ok')
    clock = 4200
    tracker.observeNote('expect Stripe test mode: ok')
    clock = 5100
    tracker.observeNote('expect Card number: ok')

    // Second handoff times out before Stripe test mode
    clock = 10000
    tracker.observeNote('systemtap Continue: ok')
    clock = 50000
    const failedSurface = reportPaymentAccessibility(`
      WebView, 0x1
        StaticText, 0x2, label: 'The server stopped responding.'
    `)
    tracker.attachFailureSurface(failedSurface)

    await tracker.drain()
    const summary = tracker.summary()
    expect(summary).toHaveLength(2)

    expect(summary[0]?.stage).toBe('initial')
    expect(summary[0]?.stripeTestModeElapsedMs).toBe(3200)
    expect(summary[0]?.cardNumberElapsedMs).toBe(4100)
    expect(summary[0]?.failedStep).toBeNull()
    expect(summary[0]?.probes.onContinue).toHaveLength(1)
    expect(summary[0]?.probes.onFailure).toHaveLength(0)

    expect(summary[1]?.stage).toBe('retried-order')
    expect(summary[1]?.stripeTestModeAt).toBeNull()
    expect(summary[1]?.failedStep).toBe('stripe-test-mode')
    expect(summary[1]?.failedElapsedMs).toBe(40000)
    expect(summary[1]?.surfaceState).toBe('safari-server-error')
    expect(summary[1]?.safariErrorIndicators?.serverStoppedResponding).toBe(true)
    expect(summary[1]?.probes.onContinue).toHaveLength(1)
    expect(summary[1]?.probes.onFailure[0]?.status).toBe(504)
  })
})
