import { afterEach, describe, expect, test } from 'bun:test'
import { addressFromRegistry } from '../../app/Actions/Customer/address-registry'

/*
 * Delivery addresses in Nordrhein-Westfalen, against the state's register.
 *
 * The register answers field lookups only, exact down to the capitals, with
 * `*` for any run of characters. The stand-in here does the same.
 */

const held = [
  { gmd: 'Wuppertal', str: 'Neumarkt', hnr: '10', adz: '' },
  { gmd: 'Wuppertal', str: 'Friedrich-Ebert-Straße', hnr: '13', adz: '' },
  { gmd: 'Wuppertal', str: 'Friedrich-Ebert-Straße', hnr: '13', adz: 'a' },
  { gmd: 'Bochum', str: 'Schlaraffiastr.', hnr: '10', adz: '' },
  { gmd: 'Mülheim an der Ruhr', str: 'Am Schloß Broich', hnr: '2', adz: '' },
]
const realFetch = globalThis.fetch
let status = 200

function register(input: RequestInfo | URL): Response {
  const params = new URL(input instanceof Request ? input.url : input).searchParams
  if (params.has('filter') || status !== 200)
    return new Response('<h1>Bad Request</h1>', { status: status === 200 ? 400 : status })
  const fits = (value: string, name: string) => new RegExp(`^${params.get(name)!.split('*').map(part => part.replace(/[.\\+?^${}()|[\]]/g, '\\$&')).join('.*')}$`, 'u').test(value)
  const features = held.filter(row => fits(row.gmd, 'gmd') && fits(row.str, 'str') && row.hnr === params.get('hnr'))
    .map((properties, at) => ({ properties, geometry: { type: 'Point', coordinates: [7.1 + at / 100, 51.2] } }))
  return Response.json({ numberMatched: features.length, features })
}

async function confirm(line: string, city = 'Wuppertal'): Promise<string | null> {
  globalThis.fetch = (async (input: RequestInfo | URL) => register(input)) as unknown as typeof fetch
  const address = await addressFromRegistry('nordrhein-westfalen', { line, city, postalCode: '' })
  return address && `${address.line}, ${address.city}`
}

afterEach(() => {
  globalThis.fetch = realFetch
  status = 200
})

describe('a delivery address in Nordrhein-Westfalen', () => {
  test('is found however the buyer writes its capitals and its street', async () => {
    expect(await confirm('Neumarkt 10')).toBe('Neumarkt 10, Wuppertal')
    expect(await confirm('NEUMARKT 10', 'wuppertal')).toBe('Neumarkt 10, Wuppertal')
    for (const street of ['Friedrich-Ebert-Straße', 'friedrich-ebert-str.', 'Friedrich-Ebert-Strasse'])
      expect(await confirm(`${street} 13`)).toBe('Friedrich-Ebert-Straße 13, Wuppertal')
    expect(await confirm('Schlaraffiastraße 10', 'Bochum')).toBe('Schlaraffiastr. 10, Bochum')
    expect(await confirm('am schloß broich 2', 'Mülheim an der Ruhr')).toBe('Am Schloß Broich 2, Mülheim an der Ruhr')
  })

  test('keeps 13 and 13a apart, and matches nothing the buyer did not write', async () => {
    expect(await confirm('Friedrich-Ebert-Straße 13a')).toBe('Friedrich-Ebert-Straße 13a, Wuppertal')
    expect(await confirm('Friedrich-Ebert-Straße 13b')).toBeNull()
    expect(await confirm('Heumarkt 10')).toBeNull()
    expect(await confirm('* 10')).toBeNull()
  })

  test('a register that refuses is a failure, not an address that does not exist', async () => {
    status = 400
    await expect(confirm('Neumarkt 10')).rejects.toThrow()
  })
})
