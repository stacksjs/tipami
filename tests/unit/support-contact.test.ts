import { describe, expect, test } from 'bun:test'
import { Glob } from 'bun'
import { DEFAULT_SUPPORT_EMAIL, supportEmail, supportMailto } from '../../app/Actions/Account/support-contact'

describe('support contact', () => {
  test('defaults to the Tipami support mailbox', () => {
    expect(supportEmail()).toBe(DEFAULT_SUPPORT_EMAIL)
    expect(DEFAULT_SUPPORT_EMAIL).toBe('support@tipami.org')
  })

  test('builds a mailto link with an encoded, translated subject', () => {
    expect(supportMailto('Tipami-Bestellung')).toBe('mailto:support@tipami.org?subject=Tipami-Bestellung')
    expect(supportMailto('Tipami order')).toBe('mailto:support@tipami.org?subject=Tipami%20order')
    expect(supportMailto('')).toBe('mailto:support@tipami.org')
  })

  test('no template or client module hard-codes a mailto address', async () => {
    const offenders: string[] = []
    for await (const file of new Glob('resources/**/*.{stx,ts}').scan('.')) {
      const source = await Bun.file(file).text()
      if (/mailto:[^"'`{\s?]+@/.test(source))
        offenders.push(file)
    }
    expect(offenders).toEqual([])
  })
})
