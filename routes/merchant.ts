import { route } from '@stacksjs/router'
import { getClaimsSearch, getMerchantAnalytics, getMerchantBoard, getMerchantFeatures, getMerchantKitchenStatus, getMerchantOrderKitchenMessages, getMerchantOrderTicket, getMerchantReferrals, getMerchantSurplusReservations, getMerchantWaitlist, postBusinessClaim, postBusinessesClaimNew, postClaimsVerify, postMerchantBusyMode, postMerchantFeatures, postMerchantLoyalty, postMerchantMenuImportApply, postMerchantMenuImportPreview, postMerchantOrderKitchenMessages, postMerchantOrderStatus, postMerchantOrderSubstitutions, postMerchantPhotos, postMerchantPrinter, postMerchantReferralsInvite, postMerchantStory, postMerchantSurplus, postMerchantSurplusPickup, postMerchantSurplusReservationsRedeem, postMerchantWaitlistStatus, postMerchantWaitlistToggle, postPartnerInquiries } from '../app/Actions/Merchant/endpoints'
import { getManageCodes, getManageDinePayments, getManageDineTabs, getManageItemEditor, getManageItemOptions, getManageMenuAvailability, getManagePromos, getManageReviewCode, getManageShares, getManageStripeConnect, getManageTables, getManageView, postManageDinePaymentRefund, postManageDineTabClose, postManageFulfilment, postManageHours, postManageItem, postManageItemArchive, postManageItemDetails, postManageItemOptions, postManageItems, postManageMenuAvailability, postManageProfile, postManagePromo, postManagePromos, postManageSharesPlan, postManageSharesPlans, postManageStripeConnectOnboarding, postManageTable, postManageTables, postManageTablesBulk, postManageTablesLayout } from '../app/Actions/Merchant/manage-endpoints'

/**
 * Merchants.
 *
 * The kitchen board and kitchen tools, claiming a listing, and the merchant portal (`/manage`).
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Merchant/endpoints.ts, app/Actions/Merchant/manage-endpoints.ts.
 */

route.get('/merchant/{slug}/board', getMerchantBoard)
route.post('/merchant/orders/{id}/status', postMerchantOrderStatus)
route.get('/claims/search', getClaimsSearch).rateLimit(60, 'minute')
route.post('/businesses/claim-new', postBusinessesClaimNew).rateLimit(15, 'minute')
route.post('/businesses/{slug}/claim', postBusinessClaim).rateLimit(20, 'minute')
route.post('/claims/verify', postClaimsVerify).rateLimit(20, 'minute')
route.get('/manage/{slug}/codes', getManageCodes)
route.get('/manage/{slug}/tables', getManageTables)
route.get('/manage/{slug}/promos', getManagePromos)
route.post('/manage/{slug}/promos', postManagePromos)
route.post('/manage/{slug}/promos/{id}', postManagePromo)
route.get('/manage/{slug}/stripe-connect', getManageStripeConnect)
route.post('/manage/{slug}/stripe-connect/onboarding', postManageStripeConnectOnboarding).rateLimit(5, 'minute')
route.post('/manage/{slug}/tables', postManageTables)
route.post('/manage/{slug}/tables/bulk', postManageTablesBulk)
route.post('/manage/{slug}/tables/layout', postManageTablesLayout)
route.post('/manage/{slug}/tables/{id}', postManageTable)
route.get('/manage/{slug}/review-code', getManageReviewCode)
route.get('/manage/{slug}/shares', getManageShares)
route.post('/manage/{slug}/shares/plans', postManageSharesPlans)
route.post('/manage/{slug}/shares/plans/{id}', postManageSharesPlan)
route.get('/manage/{slug}/dine-tabs', getManageDineTabs)
route.post('/manage/{slug}/dine-tabs/{id}/close', postManageDineTabClose)
route.get('/manage/{slug}/dine-payments', getManageDinePayments)
route.post('/manage/{slug}/dine-payments/{id}/refund', postManageDinePaymentRefund)
route.get('/manage/{slug}', getManageView)
route.get('/manage/{slug}/menu-availability', getManageMenuAvailability)
route.post('/manage/{slug}/menu-availability', postManageMenuAvailability)
route.get('/manage/{slug}/item-editor', getManageItemEditor)
route.post('/manage/{slug}/items', postManageItems)
route.post('/manage/{slug}/items/{id}/details', postManageItemDetails)
route.post('/manage/{slug}/items/{id}/archive', postManageItemArchive)
route.get('/manage/{slug}/items/{id}/options', getManageItemOptions)
route.post('/manage/{slug}/items/{id}/options', postManageItemOptions)
route.post('/manage/{slug}/items/{id}', postManageItem)
route.post('/manage/{slug}/hours', postManageHours)
route.post('/manage/{slug}/fulfilment', postManageFulfilment)
route.post('/manage/{slug}/profile', postManageProfile)

// ── Kitchen Out-of-Stock Substitutions & Buyer-Kitchen Chat ──
route.post('/merchant/{slug}/orders/{id}/substitutions', postMerchantOrderSubstitutions)
route.get('/merchant/{slug}/orders/{id}/kitchen-messages', getMerchantOrderKitchenMessages)
route.post('/merchant/{slug}/orders/{id}/kitchen-messages', postMerchantOrderKitchenMessages)

// ── Kitchen Busy Mode, Thermal Printer, Analytics, Menu Import ──
route.get('/merchant/{slug}/kitchen-status', getMerchantKitchenStatus)
route.post('/merchant/{slug}/busy-mode', postMerchantBusyMode)
route.post('/merchant/{slug}/printer', postMerchantPrinter)
route.get('/merchant/{slug}/orders/{id}/ticket', getMerchantOrderTicket)
route.get('/merchant/{slug}/analytics', getMerchantAnalytics)
route.post('/merchant/{slug}/menu/import-preview', postMerchantMenuImportPreview)
route.post('/merchant/{slug}/menu/import-apply', postMerchantMenuImportApply)

// ── Real Merchant & Review Photo Uploads + Serving ──
route.post('/merchant/{slug}/photos', postMerchantPhotos)
route.get('/merchant/{slug}/waitlist', getMerchantWaitlist)
route.post('/merchant/{slug}/waitlist/toggle', postMerchantWaitlistToggle)
route.post('/merchant/{slug}/waitlist/{uuid}/status', postMerchantWaitlistStatus)

// ── Loyalty Punch Cards, Store Credit Wallet, Co-op Pass, Referrals, Bundles ──
route.post('/merchant/{slug}/loyalty', postMerchantLoyalty)
route.post('/partner/inquiries', postPartnerInquiries).rateLimit(5, 'minute')
route.post('/merchant/{slug}/surplus', postMerchantSurplus)
route.post('/merchant/{slug}/surplus/pickups/{operation}', postMerchantSurplusPickup)

// ── Restaurant Story & Team Profile ──
route.post('/merchant/{slug}/story', postMerchantStory)

// ── Restaurant-to-Restaurant Referral Program ──
route.get('/merchant/{slug}/referrals', getMerchantReferrals)
route.post('/merchant/{slug}/referrals/invite', postMerchantReferralsInvite).rateLimit(15, 'minute')

// ── Rescue Bag Merchant QR / Pickup Code Redemption ──
route.get('/merchant/{slug}/surplus/reservations', getMerchantSurplusReservations)
route.post('/merchant/{slug}/surplus/reservations/redeem', postMerchantSurplusReservationsRedeem)
route.get('/merchant/{slug}/features', getMerchantFeatures)
route.post('/merchant/{slug}/features', postMerchantFeatures)
