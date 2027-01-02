import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { dishPhotoFor, photoFor } from '../../app/Actions/Business/imagery'
import { placeFacts } from '../../resources/functions/place-details'

const root = join(import.meta.dir, '../..')
const read = (rel: string) => readFileSync(join(root, rel), 'utf8')

describe('All 7 user persona E2E journey guards', () => {
  it('assigns produce/market imagery (never cow stock photo) to farm produce items', () => {
    const cowId = 'photo-1500595046743-cd271d694d30'
    for (const item of ['Little Gem Lettuce', 'New Potatoes', 'Rainbow Chard', 'Small Share', 'Family Share', 'Spring Harvest Box']) {
      const photo = dishPhotoFor(item, 'Produce, CSA')
      expect(photo.photoId).not.toBe(cowId)
      expect(photo.photo).not.toContain(cowId)
    }
  })

  it('omits irrelevant negative dining facts for farms and home kitchens while keeping them for restaurants', () => {
    const base = {
      offersDelivery: true,
      offersPickup: true,
      offersDineIn: false,
      ordersOnline: true,
      acceptsWaitlist: false,
      hasLoyalty: false,
      dietaryTags: [],
    }
    const farmKeys = placeFacts({ ...base, businessType: 'farm' }).map(f => f.key)
    expect(farmKeys).toEqual([
      'place_info.fact_delivery',
      'place_info.fact_pickup',
      'place_info.fact_order_online',
    ])

    const hkKeys = placeFacts({ ...base, businessType: 'home_kitchen' }).map(f => f.key)
    expect(hkKeys).toEqual([
      'place_info.fact_delivery',
      'place_info.fact_pickup',
      'place_info.fact_order_online',
    ])

    const restKeys = placeFacts({ ...base, businessType: 'restaurant' }).map(f => f.key)
    expect(restKeys).toContain('place_info.fact_dine_in')
    expect(restKeys).toContain('place_info.fact_waitlist')
    expect(restKeys).toContain('place_info.fact_loyalty')
  })

  it('orders Operations and Claims ahead of global Earnings for admin/ops surfaces', () => {
    const src = read('app/Actions/Account/surfaces.ts')
    const adminIdx = src.indexOf("surfaces.push({ key: 'admin'")
    const claimsIdx = src.indexOf("surfaces.push({ key: 'claims'")
    const earningsIdx = src.indexOf("surfaces.push({ key: 'earnings', href: '/earnings' })")
    expect(adminIdx).toBeGreaterThan(-1)
    expect(claimsIdx).toBeGreaterThan(adminIdx)
    expect(earningsIdx).toBeGreaterThan(claimsIdx)
  })

  it('gates Manage and Earnings shortcuts on Kitchen Board behind permissions for kitchen-only staff', () => {
    const src = read('resources/views/kitchen.stx')
    expect(src).toContain("canManage.set(may(account, 'business.manage'))")
    expect(src).toContain("canReadEarnings.set(may(account, 'earnings.read.own') || may(account, 'earnings.read.all'))")
    expect(src).toContain(':if="canManage()"')
    expect(src).toContain(':if="canReadEarnings()"')
    expect(src).toContain('user_stories.kitchen_completed_today')
    expect(src).toContain(':isFarm="Boolean(board()?.business?.isFarm)"')
  })

  it('tailors header workspace pill and account cards for farms, home kitchens, couriers, and admins', () => {
    const chrome = read('resources/partials/chrome.stx')
    expect(chrome).toContain("simple_ops.header_workspace_farm")
    expect(chrome).toContain("simple_ops.header_workspace_home_kitchen")
    expect(chrome).toContain("place?.type === 'farm'")
    expect(chrome).toContain("place?.type === 'home_kitchen'")

    const account = read('resources/views/account.stx')
    expect(account).toContain('user_stories.surface_desc_farm_kitchen')
    expect(account).toContain('user_stories.surface_desc_farm_manage')
    expect(account).toContain('user_stories.surface_desc_home_kitchen_manage')
    expect(account).toContain('user_stories.surface_desc_courier_earnings')
    expect(account).toContain('user_stories.surface_desc_admin_earnings')
  })

  it('gives couriers direct earnings navigation and courier-specific earnings copy', () => {
    const courier = read('resources/components/CourierConsole.stx')
    expect(courier).toContain('data-testid="courier-earnings-link"')
    expect(courier).toContain("/earnings?party=courier:")

    const earnings = read('resources/views/earnings.stx')
    expect(earnings).toContain("current.party.partyType === 'courier'")
    expect(earnings).toContain('user_stories.earnings_courier_earned_hint')
  })

  it('keeps exactly one h1 on table codes, multi-location chooser, and signed-out operator screens', () => {
    const codeSheet = read('resources/partials/code-sheet.stx')
    expect(codeSheet).not.toContain('<h1 :if="!tableSetup()"')
    expect(codeSheet).toContain('<h1 class=')

    const empty = read('resources/partials/operator-empty.stx')
    expect(empty).toContain('data-testid="operator-location-chooser"')
    expect(empty).toContain('hasOperatorHeading')
  })

  it('removes duplicate farm KPI summary on Manage, hides empty unavailable Co-op Pass, and upgrades empty cart drawer', () => {
    const manage = read('resources/views/manage.stx')
    expect(manage).toContain('hideSummary="true"')
    expect(manage).toContain('user_stories.farm_stand_items')

    const pass = read('resources/components/AccountPass.stx')
    expect(pass).toContain('showPassSection')
    expect(pass).toContain(':if="showPassSection()"')

    const placeBody = read('resources/partials/place-body.stx')
    expect(placeBody).toContain("vm.type !== 'farm'")
    expect(placeBody).toContain('data-testid="empty-cart-drawer"')
    expect(placeBody).toContain('<div :if="cartCount() > 0" class="flex justify-end mt-3">')

    const aside = read('resources/components/PlaceAside.stx')
    expect(aside).toContain('user_stories.see_all_farms')
    expect(aside).toContain('user_stories.see_all_home_kitchens')
  })

  it('adds cross-navigation on Operations, Claims, and Admin Balances and removes duplicate Claims empty copy', () => {
    const admin = read('resources/views/admin.stx')
    expect(admin).toContain('to="/claims"')
    expect(admin).toContain('to="/earnings"')
    expect(admin).toContain('#operations-listings')

    const claims = read('resources/views/claims.stx')
    expect(claims).toContain('to="/admin"')
    expect(claims).toContain('to="/earnings"')
    expect(claims).toContain('user_stories.claims_empty_body')
  })

  it('gives all 7 seeded home kitchens unique non-colliding food photos', () => {
    const slugs = [
      'ammas-table',
      'kusina-ni-baby',
      'dona-elvia-tamales',
      'ayses-kueche',
      'pierogarnia-ostersbaum',
      'mittagstisch-bei-rita',
      'hofkueche-baumberge',
    ]
    const ids = new Set(slugs.map(slug => photoFor({ slug, type: 'home_kitchen' }).photoId))
    expect(ids.size).toBe(slugs.length)
  })

  it('keeps public /partner focused on business owners without internal admin cards', () => {
    const partner = read('resources/views/partner.stx')
    expect(partner).not.toContain('partner.ops_title')
    expect(partner).not.toContain('partner.claims_title')
    expect(partner).not.toContain('partner.staff_access')
    expect(partner).toContain('#savings-calculator')
    expect(partner).toContain('user_stories.partner_claim_to_unlock')
  })

  it('fixes orphan storefront-cta-small primary buttons, PlaceSurplusWidget heading, menu-item Price alignment, and search/checkout clarity', () => {
    const surplus = read('resources/components/PlaceSurplusWidget.stx')
    expect(surplus).toContain('<h2 class="rescue-widget-title">')
    expect(surplus).not.toContain('<h3 class="rescue-widget-title">')
    expect(surplus).toContain('class="storefront-cta storefront-cta-small"')

    for (const file of [
      'resources/components/RescueBagsRail.stx',
      'resources/components/OwnerRescueBags.stx',
      'resources/components/KitchenRescuePickup.stx',
      'resources/components/MerchantOwnerDashboard.stx',
      'resources/components/AccountPass.stx',
      'resources/components/OwnerReferrals.stx',
    ]) {
      const content = read(file)
      expect(content).toContain('storefront-cta storefront-cta-small')
    }

    expect(read('resources/views/menu-item.stx')).toContain('grid gap-4 items-start sm:grid-cols-2')
    expect(read('resources/views/search.stx')).toContain('user_stories.search_popular_nearby')
    expect(read('resources/partials/place-body.stx')).toContain('data-testid="addons-skip-reassure"')
  })

  it('prevents duplicate analytics on /manage, clarifies checkout address & order confirmation, highlights live Track CTA, and cleans table QR app link', () => {
    expect(read('resources/views/manage.stx')).toContain(':hideAnalytics="true"')
    expect(read('resources/components/MerchantGrowthTools.stx')).toContain('if (!hideAnalytics())')
    expect(read('resources/partials/place-body.stx')).toContain('data-testid="checkout-need-address-hint"')
    expect(read('resources/views/track.stx')).toContain('data-testid="tracking-order-number"')
    expect(read('resources/views/orders.stx')).toContain('data-testid="orders-live-track-cta"')
    expect(read('resources/partials/table-session.stx')).toContain('user_stories.table_open_in_app')
  })

  it('keeps tablet header overflow-free, hides consumer dock on operator consoles, and fixes loyalty/reservation/discover/partner/saved polish', () => {
    expect(read('public/assets/styles/storefront.css')).toContain('@media (min-width: 768px) and (max-width: 960px)')
    expect(read('resources/partials/chrome.stx')).toContain('isOperatorScreen')
    expect(read('resources/components/PlaceLoyaltyCard.stx')).toContain('data-testid="loyalty-signed-in-hint"')
    expect(read('resources/components/PlaceReservationCard.stx')).toContain('scroll-mt-36')
    expect(read('resources/views/discover.stx')).toContain('if (open)\n          moreFilters.set(false)')
    expect(read('resources/views/partner.stx')).toContain("<option value=\"restaurant\">{{ t('type.restaurant') }}</option>")
    expect(read('resources/views/saved.stx')).toContain('data-testid="saved-empty-list-starters"')
  })

  it('frames fallback /t, /rate, and password views with h1 cards, syncs custom hero region selects, closes filters on Escape, and tightens pill counts', () => {
    const tableSession = read('resources/partials/table-session.stx')
    expect(tableSession).toContain('data-testid="table-scan-empty"')
    expect(tableSession).toContain('data-testid="table-scan-invalid"')
    expect(tableSession).toContain("t('user_stories.table_scan_title')")

    const rate = read('resources/views/rate.stx')
    expect(rate).toContain('data-testid="rate-missing-card"')
    expect(rate).toContain('data-testid="rate-refused-card"')

    expect(read('resources/views/reset-password.stx')).toContain('i-hugeicons-lock-password')
    expect(read('resources/views/password/change.stx')).toContain('i-hugeicons-lock-password')

    const hero = read('resources/components/HomeHero.stx')
    expect(hero).toContain('hasSelectedMarket')
    expect(hero).toContain('@if (openCount > 0)')

    expect(read('resources/views/index.stx')).toContain('data-testid="home-city-empty"')
    expect(read('resources/views/discover.stx')).toContain('else if (moreFilters())\n          moreFilters.set(false)')
    expect(read('resources/views/kitchen.stx')).toContain('<span class="tabular-nums">({{ stageCounts().newCount }})</span>')
    expect(read('resources/views/manage.stx')).toContain('<span class="tabular-nums">({{ activeItems().length }})</span>')

    expect(read('locales/de.yml')).toContain('hero_phone_pay_label: "Kurier"')
    expect(read('locales/nl.yml')).toContain('hero_phone_pay_label: "Koerier"')
  })

  it('fixes dark-mode theme scoping, missing h1s on not-found/group-payment views, merchant sign-in CTAs, skip-link tabindex, and 44px cart menu button', () => {
    const css = read('public/assets/styles/storefront.css')
    expect(css).toContain(":root[data-theme='dark'] {\n  --action: #ff8a63;")
    expect(css).toContain(":root[data-theme='dark'] .person-mark {")
    expect(css).not.toContain("@media (prefers-color-scheme: dark) {\n  :root {\n    --action:")

    expect(read('resources/views/people/[handle].stx')).toContain('<h1 class="font-semibold text-[22px] tracking-[-0.02em]">{{ t(\'profile.not_found_title\') }}</h1>')
    expect(read('resources/views/lists/[slug].stx')).toContain('<h1 class="font-semibold text-[22px] tracking-[-0.02em]">{{ t(\'list.not_found_title\') }}</h1>')
    expect(read('resources/views/payment/group.stx')).toContain('failed() && !bill()')
    expect(read('resources/views/codes/[slug].stx')).toContain('data-testid="codes-not-found-card"')

    expect(read('resources/views/review-code.stx')).toContain('data-testid="review-code-sign-in"')
    expect(read('resources/views/menu-availability.stx')).toContain('data-testid="menu-availability-sign-in"')
    expect(read('resources/views/menu-options.stx')).toContain('data-testid="menu-options-sign-in"')
    expect(read('resources/views/order.stx')).toContain('data-testid="order-moved-card"')

    expect(read('resources/views/carts.stx')).toContain('<main id="main-content" tabindex="-1"')
    expect(read('resources/views/carts.stx')).toContain('h-11 w-11 rounded-full web-bg-paper-sunken')
    expect(read('resources/views/orders.stx')).toContain('<main id="main-content" tabindex="-1"')
  })

  it('seeds unique Amsterdam demo businesses with menus, adds inline reorder preview on /orders, cleans duplicate migrations, and serves /apps', async () => {
    const { NL_PARTNERS } = await import('../../database/data/businesses')
    const { MENUS } = await import('../../database/data/menus')
    expect(NL_PARTNERS.length).toBeGreaterThanOrEqual(7)
    const nlPhotos = new Set(NL_PARTNERS.map(b => photoFor(b).photoId))
    expect(nlPhotos.size).toBe(NL_PARTNERS.length)
    expect(photoFor({ slug: 'boerderij-waterland', type: 'farm' }).photoId).not.toBe('photo-1500595046743-cd271d694d30')
    for (const business of NL_PARTNERS)
      expect(MENUS[business.slug]?.length ?? 0).toBeGreaterThan(0)

    const ordersView = read('resources/views/orders.stx')
    expect(ordersView).toContain('data-testid="orders-reorder-preview"')
    expect(ordersView).toContain('data-testid="orders-reorder-confirm"')
    expect(ordersView).toContain('data-testid="orders-reorder-unavailable"')
    expect(ordersView).toContain('if (cart.unavailableItems?.length > 0)')

    const appsView = read('resources/views/apps.stx')
    expect(appsView).toContain('<AppDownloadBand asMainHeading="true" />')
    expect(read('resources/components/AppDownloadBand.stx')).toContain('@if (asMainHeading)')
    expect(read('resources/partials/footer.stx')).toContain('href="{{ footerPrefix }}/apps"')

    const passMigration = read('database/migrations/1798071000013-rebuild-membership_passes.sql')
    const waitlistMigration = read('database/migrations/1798071000015-rebuild-waitlist_entries.sql')
    expect(passMigration).toContain('-- qb:generated')
    expect(passMigration).toContain('REFERENCES "customers"("id") ON DELETE SET NULL')
    expect(waitlistMigration).toContain('-- qb:generated')
    expect(waitlistMigration).toContain('REFERENCES "businesses"("id") ON DELETE CASCADE')
    expect(waitlistMigration).toContain('REFERENCES "customers"("id") ON DELETE SET NULL')
    expect(waitlistMigration).toContain('REFERENCES "tables"("id") ON DELETE SET NULL')
  })

  it('tailors partner onboarding by business type, adds clear search actions, and fixes shares signed-in prompt and dine-out filter reset', () => {
    const partnerView = read('resources/views/partner.stx')
    expect(partnerView).toContain("const requestedBizType = (initParams.get('type') || '').trim()")
    expect(partnerView).toContain('autocomplete="organization"')
    expect(partnerView).toContain("@click=\"onClaimSearch('')\"")

    const homeKitchensView = read('resources/views/home-kitchens.stx')
    expect(homeKitchensView).toContain('/partner?type=home_kitchen#partner-apply')

    const sharesView = read('resources/views/shares.stx')
    expect(sharesView).toContain('/partner?type=farm#partner-apply')
    expect(sharesView).toContain(':if="signedIn()" href="#farm-boxes"')

    const ordersView = read('resources/views/orders.stx')
    expect(ordersView).toContain("@click=\"orderQuery.set('')\"")

    const dineOutComponent = read('resources/components/DineOutDiscovery.stx')
    expect(dineOutComponent).toContain('function resetFilters(): void')
    expect(dineOutComponent).toContain("@click=\"resetFilters()\"")
  })
})
