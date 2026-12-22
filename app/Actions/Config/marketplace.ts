import { db, parseSqlDateTime } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { evaluatePunchCard as coreEvaluatePunchCard } from '@stacksjs/commerce/loyalty'
import type { MarketplaceConfig, MarketplaceFeatureKey } from '../../../config/marketplace'
import { t } from '../Locale/translate'
import { marketplaceConfigDefaults } from '../../../config/marketplace'

/**
 * Runtime marketplace configuration & per-business feature flags.
 *
 * Reads typed defaults from `config/marketplace.ts`, overlays any ops-level
 * overrides persisted in `marketplace_settings`, and lets individual kitchens
 * configure their own enabled modules in `businesses.features_json`.
 */

export interface BusinessFeatureSettings {
  loyaltyEnabled: boolean
  rescueBagsEnabled: boolean
  storyEnabled: boolean
  groupOrderingEnabled: boolean
  waitlistEnabled: boolean
}

const DEFAULT_BUSINESS_FEATURES: BusinessFeatureSettings = {
  loyaltyEnabled: true,
  rescueBagsEnabled: true,
  storyEnabled: true,
  groupOrderingEnabled: true,
  waitlistEnabled: false,
}

let cachedOverride: { at: number, patch: Partial<MarketplaceConfig> } | null = null
const CACHE_TTL_MS = 10_000

export function invalidateMarketplaceConfigCache(): void {
  cachedOverride = null
}

function deepMergeConfig(base: MarketplaceConfig, patch: Partial<MarketplaceConfig>): MarketplaceConfig {
  return {
    features: { ...base.features, ...(patch.features ?? {}) },
    loyalty: {
      ...base.loyalty,
      ...(patch.loyalty ?? {}),
      presets: Array.isArray(patch.loyalty?.presets) && patch.loyalty.presets.length > 0
        ? patch.loyalty.presets
        : base.loyalty.presets,
    },
    surplus: { ...base.surplus, ...(patch.surplus ?? {}) },
    localsSeal: { ...base.localsSeal, ...(patch.localsSeal ?? {}) },
    referrals: {
      ...base.referrals,
      ...(patch.referrals ?? {}),
      consumerRewardCents: { ...base.referrals.consumerRewardCents, ...(patch.referrals?.consumerRewardCents ?? {}) },
      merchantBonusCents: { ...base.referrals.merchantBonusCents, ...(patch.referrals?.merchantBonusCents ?? {}) },
    },
    membershipPass: {
      ...base.membershipPass,
      ...(patch.membershipPass ?? {}),
      monthlyCents: { ...base.membershipPass.monthlyCents, ...(patch.membershipPass?.monthlyCents ?? {}) },
    },
    autonomousDelivery: {
      ...base.autonomousDelivery,
      ...(patch.autonomousDelivery ?? {}),
    },
    taxonomies: base.taxonomies,
  }
}

async function readSavedConfig(): Promise<Partial<MarketplaceConfig>> {
  const rows = await db.unsafe(
    'SELECT value_json FROM marketplace_settings WHERE key = ? LIMIT 1',
    ['marketplace_config'],
  ).execute() as unknown as Array<{ value_json?: string }>
  const raw = rows[0]?.value_json
  return raw ? JSON.parse(raw) as Partial<MarketplaceConfig> : {}
}

export async function getMarketplaceConfig(): Promise<MarketplaceConfig> {
  const now = Date.now()
  if (cachedOverride && (now - cachedOverride.at) < CACHE_TTL_MS)
    return deepMergeConfig(marketplaceConfigDefaults, cachedOverride.patch)

  try {
    const patch = await readSavedConfig()
    cachedOverride = { at: now, patch }
    return deepMergeConfig(marketplaceConfigDefaults, patch)
  }
  catch (error) {
    log.warn('Failed to load marketplace_settings override, falling back to defaults', { error })
    return marketplaceConfigDefaults
  }
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value)
  if (!Number.isFinite(n))
    return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function clampFloat(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value)
  if (!Number.isFinite(n))
    return fallback
  return Math.max(min, Math.min(max, n))
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function sanitizeConfig(merged: MarketplaceConfig, base: MarketplaceConfig): MarketplaceConfig {
  const features = Object.fromEntries(
    (Object.keys(base.features) as MarketplaceFeatureKey[]).map(key => [
      key,
      boolOr(merged.features?.[key], base.features[key]),
    ]),
  ) as MarketplaceConfig['features']

  const loyaltyPresets = Array.isArray(merged.loyalty?.presets)
    ? merged.loyalty.presets
        .filter((p): p is MarketplaceConfig['loyalty']['presets'][number] => Boolean(p && typeof p === 'object'))
        .slice(0, 10)
        .map((p, idx) => ({
          id: String(p.id || `preset_${idx + 1}`).slice(0, 48),
          label: String(p.label || 'Reward').slice(0, 120),
          targetStamps: clampInt(p.targetStamps, 5, 1, 50),
          rewardPercent: clampInt(p.rewardPercent, 0, 0, 100),
          rewardCents: clampInt(p.rewardCents, 0, 0, 100_000),
          minOrderCents: clampInt(p.minOrderCents, 0, 0, 100_000),
        }))
    : base.loyalty.presets

  return {
    features,
    loyalty: {
      defaultTargetStamps: clampInt(merged.loyalty?.defaultTargetStamps, base.loyalty.defaultTargetStamps, 1, 50),
      defaultRewardPercent: clampInt(merged.loyalty?.defaultRewardPercent, base.loyalty.defaultRewardPercent, 0, 100),
      defaultRewardCents: clampInt(merged.loyalty?.defaultRewardCents, base.loyalty.defaultRewardCents, 0, 100_000),
      percentageCreditBasisCents: clampInt(merged.loyalty?.percentageCreditBasisCents, base.loyalty.percentageCreditBasisCents, 500, 100_000),
      maxTargetStamps: clampInt(merged.loyalty?.maxTargetStamps, base.loyalty.maxTargetStamps, 1, 100),
      maxDiscountCapCents: clampInt(merged.loyalty?.maxDiscountCapCents, base.loyalty.maxDiscountCapCents, 100, 200_000),
      stampExpiryDays: clampInt(merged.loyalty?.stampExpiryDays, base.loyalty.stampExpiryDays, 0, 3650),
      allowStackingWithPromos: boolOr(merged.loyalty?.allowStackingWithPromos, base.loyalty.allowStackingWithPromos),
      presets: loyaltyPresets.length > 0 ? loyaltyPresets : base.loyalty.presets,
    },
    surplus: {
      minDiscountPercent: clampInt(merged.surplus?.minDiscountPercent, base.surplus.minDiscountPercent, 5, 95),
      minOriginalPriceCents: clampInt(merged.surplus?.minOriginalPriceCents, base.surplus.minOriginalPriceCents, 100, 100_000),
      minRescuePriceCents: clampInt(merged.surplus?.minRescuePriceCents, base.surplus.minRescuePriceCents, 50, 50_000),
      maxQuantityPerReservation: clampInt(merged.surplus?.maxQuantityPerReservation, base.surplus.maxQuantityPerReservation, 1, 20),
      maxActiveHoldsPerBuyer: clampInt(merged.surplus?.maxActiveHoldsPerBuyer, base.surplus.maxActiveHoldsPerBuyer, 1, 20),
      defaultPickupStart: /^\d{2}:\d{2}$/.test(String(merged.surplus?.defaultPickupStart ?? '')) ? String(merged.surplus.defaultPickupStart) : base.surplus.defaultPickupStart,
      defaultPickupEnd: /^\d{2}:\d{2}$/.test(String(merged.surplus?.defaultPickupEnd ?? '')) ? String(merged.surplus.defaultPickupEnd) : base.surplus.defaultPickupEnd,
      autoExpirePastWindow: boolOr(merged.surplus?.autoExpirePastWindow, base.surplus.autoExpirePastWindow),
    },
    localsSeal: {
      minFiveStarReviews: clampInt(merged.localsSeal?.minFiveStarReviews, base.localsSeal.minFiveStarReviews, 1, 1000),
      minRatingAverage: clampFloat(merged.localsSeal?.minRatingAverage, base.localsSeal.minRatingAverage, 1, 5),
      minRatingCount: clampInt(merged.localsSeal?.minRatingCount, base.localsSeal.minRatingCount, 1, 10_000),
      requireVerifiedOrLocal: boolOr(merged.localsSeal?.requireVerifiedOrLocal, base.localsSeal.requireVerifiedOrLocal),
    },
    referrals: {
      consumerRewardCents: {
        usd: clampInt(merged.referrals?.consumerRewardCents?.usd, base.referrals.consumerRewardCents.usd ?? 500, 0, 50_000),
        eur: clampInt(merged.referrals?.consumerRewardCents?.eur, base.referrals.consumerRewardCents.eur ?? 500, 0, 50_000),
      },
      consumerMinOrderCents: clampInt(merged.referrals?.consumerMinOrderCents, base.referrals.consumerMinOrderCents, 0, 100_000),
      merchantBonusCents: {
        usd: clampInt(merged.referrals?.merchantBonusCents?.usd, base.referrals.merchantBonusCents.usd ?? 5000, 0, 100_000),
        eur: clampInt(merged.referrals?.merchantBonusCents?.eur, base.referrals.merchantBonusCents.eur ?? 5000, 0, 100_000),
      },
      merchantMinFirstOrderCents: clampInt(merged.referrals?.merchantMinFirstOrderCents, base.referrals.merchantMinFirstOrderCents, 0, 100_000),
      autoCreditLedger: boolOr(merged.referrals?.autoCreditLedger, base.referrals.autoCreditLedger),
    },
    membershipPass: {
      planCode: String(merged.membershipPass?.planCode || base.membershipPass.planCode).trim().slice(0, 64) || base.membershipPass.planCode,
      monthlyCents: {
        usd: clampInt(merged.membershipPass?.monthlyCents?.usd, base.membershipPass.monthlyCents.usd ?? 799, 0, 50_000),
        eur: clampInt(merged.membershipPass?.monthlyCents?.eur, base.membershipPass.monthlyCents.eur ?? 699, 0, 50_000),
      },
      minOrderCents: clampInt(merged.membershipPass?.minOrderCents, base.membershipPass.minOrderCents, 0, 100_000),
      serviceFeeDiscountPercent: clampInt(merged.membershipPass?.serviceFeeDiscountPercent, base.membershipPass.serviceFeeDiscountPercent, 0, 100),
      annualDiscountPercent: clampInt(merged.membershipPass?.annualDiscountPercent, base.membershipPass.annualDiscountPercent, 0, 90),
    },
    autonomousDelivery: {
      enabled: boolOr(merged.autonomousDelivery?.enabled, base.autonomousDelivery.enabled),
      zeroTipWhenMatched: boolOr(merged.autonomousDelivery?.zeroTipWhenMatched, base.autonomousDelivery.zeroTipWhenMatched),
    },
    taxonomies: base.taxonomies,
  }
}

export async function saveMarketplaceConfigOverride(
  patch: Partial<MarketplaceConfig>,
): Promise<MarketplaceConfig> {
  // Read afresh, and let a failed read fail the save: merging into the cached
  // or default settings would write those over the saved ones.
  const current = deepMergeConfig(marketplaceConfigDefaults, await readSavedConfig())
  const safePatch = patch && typeof patch === 'object' ? patch : {}
  const merged = sanitizeConfig(deepMergeConfig(current, safePatch), marketplaceConfigDefaults)
  const serialized = JSON.stringify({
    features: merged.features,
    loyalty: merged.loyalty,
    surplus: merged.surplus,
    localsSeal: merged.localsSeal,
    referrals: merged.referrals,
    membershipPass: merged.membershipPass,
    autonomousDelivery: merged.autonomousDelivery,
  })

  await db.unsafe(`
    INSERT INTO marketplace_settings (key, value_json, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
  `, ['marketplace_config', serialized]).execute()

  invalidateMarketplaceConfigCache()
  return merged
}

export function parseBusinessFeatures(raw: unknown): BusinessFeatureSettings {
  if (!raw)
    return { ...DEFAULT_BUSINESS_FEATURES }
  let parsed: Record<string, unknown> | null = null
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>
    }
    catch {}
  }
  else if (typeof raw === 'object' && raw !== null) {
    parsed = raw as Record<string, unknown>
  }
  if (!parsed)
    return { ...DEFAULT_BUSINESS_FEATURES }

  return {
    loyaltyEnabled: parsed.loyaltyEnabled === undefined ? true : Boolean(parsed.loyaltyEnabled),
    rescueBagsEnabled: parsed.rescueBagsEnabled === undefined ? true : Boolean(parsed.rescueBagsEnabled),
    storyEnabled: parsed.storyEnabled === undefined ? true : Boolean(parsed.storyEnabled),
    groupOrderingEnabled: parsed.groupOrderingEnabled === undefined ? true : Boolean(parsed.groupOrderingEnabled),
    waitlistEnabled: parsed.waitlistEnabled === undefined ? false : Boolean(parsed.waitlistEnabled),
  }
}

export async function saveBusinessFeatureSettings(
  businessSlug: string,
  input: Partial<BusinessFeatureSettings>,
): Promise<{ ok: true, features: BusinessFeatureSettings } | { ok: false, status: 404, reason: string }> {
  const rows = await db.unsafe(
    'SELECT id, features_json FROM businesses WHERE slug = ? AND deleted_at IS NULL LIMIT 1',
    [businessSlug],
  ).execute() as unknown as Array<{ id: number, features_json?: string }>
  const biz = rows[0]
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  const existing = parseBusinessFeatures(biz.features_json)
  const next: BusinessFeatureSettings = {
    loyaltyEnabled: input.loyaltyEnabled === undefined ? existing.loyaltyEnabled : Boolean(input.loyaltyEnabled),
    rescueBagsEnabled: input.rescueBagsEnabled === undefined ? existing.rescueBagsEnabled : Boolean(input.rescueBagsEnabled),
    storyEnabled: input.storyEnabled === undefined ? existing.storyEnabled : Boolean(input.storyEnabled),
    groupOrderingEnabled: input.groupOrderingEnabled === undefined ? existing.groupOrderingEnabled : Boolean(input.groupOrderingEnabled),
    waitlistEnabled: input.waitlistEnabled === undefined ? existing.waitlistEnabled : Boolean(input.waitlistEnabled),
  }

  await db.unsafe(
    'UPDATE businesses SET features_json = ?, accepts_waitlist = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [JSON.stringify(next), next.waitlistEnabled ? 1 : 0, Number(biz.id)],
  ).execute()

  return { ok: true, features: next }
}

/** Whether a card's stamps have run out, counted from the last one. Never while expiry is off. */
export function stampsExpired(lastStampAt: unknown, config: MarketplaceConfig, now = new Date()): boolean {
  const days = config.loyalty.stampExpiryDays
  // A card's updated_at, which SQLite may have written without a zone.
  const last = parseSqlDateTime(lastStampAt)?.valueOf() ?? Number.NaN
  return days > 0 && Number.isFinite(last) && now.getTime() - last > days * 86_400_000
}

/**
 * Evaluate a punch card against an order subtotal using `@stacksjs/commerce/loyalty`
 * plus configurable percentage discounts, discount caps, and stamp expiry.
 */
export function evaluateConfigurablePunchCard(
  state: {
    currentStamps: number
    targetStamps: number
    rewardCents: number
    rewardPercent?: number
    minimumOrderCents?: number
    lastStampAt?: string | null
  },
  orderSubtotalCents: number,
  config: MarketplaceConfig = marketplaceConfigDefaults,
  now = new Date(),
): {
  currentStamps: number
  targetStamps: number
  stampsRemaining: number
  canRedeem: boolean
  expired: boolean
  discountCents: number
  rewardPercent: number
  nextStampsAfterOrder: number
} {
  const expired = stampsExpired(state.lastStampAt, config, now)
  const effectiveStamps = expired ? 0 : Math.max(0, Math.trunc(state.currentStamps))
  const rewardPercent = Math.max(0, Math.min(100, Math.round(state.rewardPercent ?? 0)))
  const safeSubtotal = Math.max(0, Math.round(orderSubtotalCents))

  const baseEval = coreEvaluatePunchCard({
    currentStamps: effectiveStamps,
    targetStamps: state.targetStamps,
    rewardCents: rewardPercent > 0
      ? Math.min(config.loyalty.maxDiscountCapCents || safeSubtotal, Math.round((safeSubtotal * rewardPercent) / 100))
      : state.rewardCents,
    minimumOrderCents: state.minimumOrderCents,
  }, safeSubtotal)

  const hasReward = rewardPercent > 0 || state.rewardCents > 0
  return {
    currentStamps: baseEval.currentStamps,
    targetStamps: baseEval.targetStamps,
    stampsRemaining: baseEval.stampsRemaining,
    canRedeem: hasReward && baseEval.canRedeem,
    expired,
    discountCents: hasReward ? baseEval.rewardCents : 0,
    rewardPercent,
    nextStampsAfterOrder: baseEval.nextStampsAfterOrder,
  }
}

export function evaluateConfigurableSurplusBag(
  draft: { originalPriceCents: number, rescuePriceCents: number, quantityTotal: number },
  config: MarketplaceConfig = marketplaceConfigDefaults,
): { ok: true, savingsPercent: number, originalPriceCents: number, rescuePriceCents: number, quantityTotal: number } | { ok: false, reason: string } {
  const minOrig = config.surplus.minOriginalPriceCents
  const minRescue = config.surplus.minRescuePriceCents
  const minDiscount = config.surplus.minDiscountPercent

  const original = Math.round(Number(draft.originalPriceCents) || 0)
  const rescue = Math.round(Number(draft.rescuePriceCents) || 0)
  const qty = Math.max(1, Math.min(100, Math.round(Number(draft.quantityTotal) || 1)))

  if (original < minOrig)
    return { ok: false, reason: t('refusals.bag_original', { amount: (minOrig / 100).toFixed(2) }) }
  if (rescue < minRescue || rescue >= original)
    return { ok: false, reason: t('refusals.bag_price', { amount: (minRescue / 100).toFixed(2) }) }

  const savingsPercent = Math.max(1, Math.min(95, Math.round(((original - rescue) / original) * 100)))
  if (savingsPercent < minDiscount)
    return { ok: false, reason: t('refusals.bag_discount', { percent: minDiscount }) }

  return { ok: true, savingsPercent, originalPriceCents: original, rescuePriceCents: rescue, quantityTotal: qty }
}

export function evaluateConfigurableLocalsSeal(
  fiveStarCount: number,
  ratingAverage: number,
  ratingCount: number,
  config: MarketplaceConfig = marketplaceConfigDefaults,
): boolean {
  if (!config.features.localsSeal)
    return false
  return fiveStarCount >= config.localsSeal.minFiveStarReviews
    || (!config.localsSeal.requireVerifiedOrLocal
      && ratingAverage >= config.localsSeal.minRatingAverage
      && ratingCount >= config.localsSeal.minRatingCount)
}
