import { appendFileSync } from 'node:fs'

export function eurCheckoutEnvironment(source: Record<string, string | undefined>): string[] {
  const regular = 'TIPAMI_STRIPE_EUR_CHECKOUT_CONFIGURATION'
  const advance = 'TIPAMI_STRIPE_EUR_SEPA_CHECKOUT_CONFIGURATION'
  const wero = 'TIPAMI_STRIPE_EUR_WERO_CHECKOUT_CONFIGURATION'
  const lines: string[] = []
  for (const name of [regular, advance, wero]) {
    const value = source[name]
    if (!value)
      continue
    if (source.TIPAMI_STRIPE_CONNECT_ENABLED !== 'true' || !/^pmc_[A-Za-z0-9]+$/.test(value))
      throw new Error(`${name} requires sandbox Connect and a Stripe payment method configuration ID.`)
    lines.push(`${name}=${value}`)
  }

  if (source[advance]) {
    if (source[advance] === source[regular])
      throw new Error('Advance SEPA checkout requires a separate payment method configuration.')
    if (!/^whsec_[A-Za-z0-9]+$/.test(source.STRIPE_ORDER_WEBHOOK_SECRET ?? ''))
      throw new Error('Advance SEPA checkout requires the order settlement webhook.')
  }

  if (source[wero]) {
    if (source[wero] === source[regular] || source[wero] === source[advance])
      throw new Error('Standalone Wero checkout requires a separate payment method configuration.')
    if (!/^whsec_[A-Za-z0-9]+$/.test(source.STRIPE_ORDER_WEBHOOK_SECRET ?? ''))
      throw new Error('Standalone Wero checkout requires the order settlement webhook.')
  }
  return lines
}

if (import.meta.main) {
  try {
    const lines = eurCheckoutEnvironment(process.env)
    if (lines.length > 0)
      appendFileSync('.env', `${lines.join('\n')}\n`)
  }
  catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : 'Could not write EUR checkout configuration.'}`)
    process.exitCode = 1
  }
}
