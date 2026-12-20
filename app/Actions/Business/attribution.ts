import { db } from '@stacksjs/database'
import { currentLocale, t } from '../Locale/translate'

/**
 * Live data-source and media attribution summary for `/data-sources` (`/attribution` redirects there).
 *
 * Counts active (non-deleted) directory listings grouped by `businesses.source`
 * (`osm`, `fsq`, `curated`, `partner`) and active gallery photo credits from
 * `business_photos.credit`, as documented in `Business.ts` and `BusinessPhoto.ts`.
 * Falls back cleanly to empty live counts when rendered outside a live database
 * (for example during standalone STX template compilation).
 */

export type DirectorySourceKey = 'osm' | 'fsq' | 'curated' | 'partner'

export interface DirectorySourceSummary {
  source: DirectorySourceKey
  count: number
  label: string
  countLabel: string
  license: string | null
  licenseUrl: string | null
}

export interface PhotoCreditSummary {
  credit: string
  count: number
  countLabel: string
}

export interface AttributionSummary {
  hasLiveData: boolean
  totalListings: number
  totalListingsLabel: string
  sources: DirectorySourceSummary[]
  totalCreditedPhotos: number
  photoCredits: PhotoCreditSummary[]
}

const SOURCE_ORDER: readonly DirectorySourceKey[] = ['osm', 'fsq', 'curated', 'partner']

const SOURCE_LICENSES: Record<DirectorySourceKey, { license: string | null, licenseUrl: string | null }> = {
  osm: { license: 'ODbL', licenseUrl: 'https://www.openstreetmap.org/copyright' },
  fsq: { license: 'Apache 2.0', licenseUrl: 'https://opensource.foursquare.com/os-places/' },
  curated: { license: null, licenseUrl: null },
  partner: { license: null, licenseUrl: null },
}

const MAX_PHOTO_CREDITS = 200

function isDirectorySourceKey(value: string): value is DirectorySourceKey {
  return value === 'osm' || value === 'fsq' || value === 'curated' || value === 'partner'
}

function formatNumber(value: number, locale: string): string {
  try {
    return new Intl.NumberFormat(locale).format(value)
  }
  catch {
    return String(value)
  }
}

export async function loadAttributionSummary(localeOverride?: string): Promise<AttributionSummary> {
  const locale = localeOverride || currentLocale()
  const counts: Record<DirectorySourceKey, number> = {
    osm: 0,
    fsq: 0,
    curated: 0,
    partner: 0,
  }

  let hasLiveData = false
  let totalListings = 0
  let totalCreditedPhotos = 0
  const photoCredits: PhotoCreditSummary[] = []

  try {
    const sourceRows = await db.unsafe(`
      SELECT COALESCE(source, 'curated') AS source, COUNT(*) AS count
      FROM businesses
      WHERE deleted_at IS NULL
      GROUP BY COALESCE(source, 'curated')
    `).execute() as unknown as Array<{ source?: string, count?: number | string }>

    hasLiveData = true

    for (const row of sourceRows) {
      const key = String(row.source ?? 'curated').trim().toLowerCase()
      const count = Number(row.count ?? 0)
      if (!Number.isFinite(count) || count <= 0)
        continue
      if (isDirectorySourceKey(key))
        counts[key] += count
      else
        counts.curated += count
      totalListings += count
    }

    const creditRows = await db.unsafe(`
      SELECT TRIM(bp.credit) AS credit, COUNT(*) AS count
      FROM business_photos bp
      INNER JOIN businesses b ON b.id = bp.business_id
      WHERE b.deleted_at IS NULL AND TRIM(COALESCE(bp.credit, '')) <> ''
      GROUP BY TRIM(bp.credit)
      ORDER BY COUNT(*) DESC, TRIM(bp.credit) ASC
      LIMIT ${MAX_PHOTO_CREDITS}
    `).execute() as unknown as Array<{ credit?: string, count?: number | string }>

    for (const row of creditRows) {
      const credit = String(row.credit ?? '').trim()
      const count = Number(row.count ?? 0)
      if (!credit || !Number.isFinite(count) || count <= 0)
        continue
      totalCreditedPhotos += count
      const formatted = formatNumber(count, locale)
      photoCredits.push({
        credit,
        count,
        countLabel: count === 1
          ? t('data_sources.photo_count_one', { count: formatted })
          : t('data_sources.photo_count_many', { count: formatted }),
      })
    }
  }
  catch {
    // Compile-time STX checks run without a migrated database; render the static
    // license disclosures without crashing the template.
  }

  const sources: DirectorySourceSummary[] = []
  for (const source of SOURCE_ORDER) {
    const count = counts[source]
    if (count <= 0)
      continue
    const meta = SOURCE_LICENSES[source]
    const formatted = formatNumber(count, locale)
    sources.push({
      source,
      count,
      label: t(`data_sources.source_${source}`),
      countLabel: count === 1
        ? t('data_sources.listing_count_one', { count: formatted })
        : t('data_sources.listing_count_many', { count: formatted }),
      license: meta.license,
      licenseUrl: meta.licenseUrl,
    })
  }

  return {
    hasLiveData,
    totalListings,
    totalListingsLabel: t('data_sources.listings_total', { count: formatNumber(totalListings, locale) }),
    sources,
    totalCreditedPhotos,
    photoCredits,
  }
}
