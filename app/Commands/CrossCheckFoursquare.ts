import { writeFileSync } from 'node:fs'
import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import type { FoursquareFormat } from '../Actions/Admin/foursquare-crosscheck'
import { crossCheckFoursquareDirectory, readFoursquareExtract } from '../Actions/Admin/foursquare-crosscheck'
import { REGIONS } from '../Actions/Business/regions'

const ALLOWED_FORMATS: readonly FoursquareFormat[] = ['auto', 'json', 'ndjson', 'csv']

export default defineCommand({
  name: 'import:places:foursquare <file>',
  description: 'Cross-check an authorized local Foursquare OS Places extract (JSON, NDJSON, or CSV) against Tipami directory listings',
  options: {
    '--region <slug>': `Featured region: ${REGIONS.map(region => region.slug).join(', ')}`,
    '--format <type>': 'Input format: auto, json, ndjson, or csv',
    '--output <path>': 'Optional file path to write the JSON cross-check report',
  },
  async handle(options, file) {
    const input = Bun.file(file)
    if (!await input.exists() || input.size > 20_000_000)
      throw new Error('Choose an existing Foursquare extract file smaller than 20 MB.')

    const region = typeof options.region === 'string' && options.region.trim() ? options.region.trim() : 'los-angeles'
    const format = (typeof options.format === 'string' && options.format.trim() ? options.format.trim() : 'auto') as FoursquareFormat
    if (!ALLOWED_FORMATS.includes(format))
      throw new Error('Pass --format as auto, json, ndjson, or csv.')

    const extract = readFoursquareExtract(await input.text(), region, format)
    const report = await crossCheckFoursquareDirectory(extract)
    const serialized = JSON.stringify(report, null, 2)

    if (typeof options.output === 'string' && options.output.trim())
      writeFileSync(options.output.trim(), `${serialized}\n`)
    else
      await printAsync(serialized)
  },
})
