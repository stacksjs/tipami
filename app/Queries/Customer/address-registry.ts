import { Database } from 'bun:sqlite'
import { projectPath } from '@stacksjs/path'

let venturaIndex: Database | undefined

// The county ArcGIS endpoint takes a single WHERE expression and has no
// binding API. Keep both inputs strictly numeric, preserving leading zeros.
export function countyAddressQuery(number: string, postalCode: string): URLSearchParams {
  if (!/^\d{1,8}$/.test(number) || !/^\d{5}$/.test(postalCode))
    throw new TypeError('Invalid address number or ZIP code.')
  return new URLSearchParams({
    where: `Number = '${number}' AND ZipCode = '${postalCode}' AND UnitName IS NULL`,
    outFields: 'FullName,NumberSuffix,ZipCode,PostComm1,PostComm2,PostComm3,LegalComm',
    resultRecordCount: '150',
    outSR: '4326',
    f: 'json',
  })
}

export function venturaAddressRows(houseNumber: string, postalCode: string) {
  venturaIndex ??= new Database(projectPath('app/Data/ventura-addresses.sqlite3'), { readonly: true, strict: true })
  return venturaIndex.query<{
    street: string
    city: string
    municipality: string
    longitude: number
    latitude: number
  }, [string, string]>(`
    SELECT street, city, municipality, longitude, latitude
    FROM address_points
    WHERE postal_code = ? AND house_number = ?
  `).all(postalCode, houseNumber)
}
