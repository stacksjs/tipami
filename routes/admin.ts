import { route } from '@stacksjs/router'
import { getAdminCourierCoverage, getAdminCourierInvitationLink, getAdminCourierInvitations, getAdminDeliveryIssues, getAdminGuards, getAdminListingDetails, getAdminListingMerge, getAdminListings, getAdminMarketplaceOverview, getAdminMarkets, getAdminReviewFlags, getAdminReviewHolds, getAdminServerSetup, getClaims, postAdminCourierCoverage, postAdminCourierInvitationRevoke, postAdminCourierInvitations, postAdminDeliveryAssignmentRelease, postAdminDeliveryIssueCancel, postAdminDeliveryIssueRetry, postAdminDeliveryIssueRetryRefund, postAdminListingAction, postAdminListingDetails, postAdminListingMerge, postAdminMarketOrders, postAdminMarketplaceConfig, postAdminRestaurantHandoverRecover, postAdminReviewFlagDecide, postAdminReviewHoldDecide, postClaimDecision } from '../app/Actions/Admin/endpoints'
import { getAdminImpersonationUsers, postAdminImpersonationStart, postAdminImpersonationStop } from '../app/Actions/Admin/impersonation-endpoints'
import { getAdminCancellationPaymentRefundEvidence, getAdminCancellationPayments, getAdminCancellationPaymentsByOrder, getAdminConnectTransferBalance, getAdminDestinationSettlements, getAdminDineRefunds, getAdminFarmBoxHolds, getAdminIssueSettlement, getAdminIssues, getAdminPaymentReversals, getAdminUnplacedGroupPayments, getAdminWalletTransfers, postAdminCancellationPaymentRetry, postAdminDestinationSettlementRecheck, postAdminDineRefundRecheck, postAdminDineRefundSettled, postAdminIssueDecide, postAdminIssueRecheck, postAdminIssueSettlementResolve, postAdminPaymentReversalHandled, postAdminWalletTransferRecheck } from '../app/Actions/Admin/money-endpoints'

/**
 * Operations console.
 *
 * The `/admin` operations console: listings, delivery issues, money checks, couriers and markets, claims and moderation.
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Admin/endpoints.ts, app/Actions/Admin/money-endpoints.ts.
 */

route.get('/claims', getClaims)
route.post('/claims/{id}/{decision}', postClaimDecision).rateLimit(60, 'minute')
route.get('/admin/marketplace-overview', getAdminMarketplaceOverview)
route.get('/admin/guards', getAdminGuards)
route.get('/admin/server-setup', getAdminServerSetup)
route.get('/admin/listings', getAdminListings)
route.get('/admin/listings/{slug}/details', getAdminListingDetails)
route.post('/admin/listings/{slug}/details', postAdminListingDetails).rateLimit(60, 'minute')
route.get('/admin/listings/{slug}/merge', getAdminListingMerge)
route.post('/admin/listings/{slug}/merge', postAdminListingMerge).rateLimit(60, 'minute')
route.post('/admin/listings/{slug}/{action}', postAdminListingAction).rateLimit(60, 'minute')
route.get('/admin/delivery-issues', getAdminDeliveryIssues)
route.post('/admin/restaurant-handovers/{id}/recover', postAdminRestaurantHandoverRecover).rateLimit(60, 'minute')
route.post('/admin/delivery-issues/{stop}/retry', postAdminDeliveryIssueRetry).rateLimit(60, 'minute')
route.post('/admin/delivery-issues/{stop}/cancel', postAdminDeliveryIssueCancel).rateLimit(60, 'minute')
route.post('/admin/delivery-issues/{stop}/retry-refund', postAdminDeliveryIssueRetryRefund).rateLimit(60, 'minute')
route.get('/admin/farm-box-holds', getAdminFarmBoxHolds)
route.get('/admin/unplaced-group-payments', getAdminUnplacedGroupPayments)
route.get('/admin/cancellation-payments', getAdminCancellationPayments)
route.get('/admin/cancellation-payments/by-order/{id}', getAdminCancellationPaymentsByOrder)
route.get('/admin/cancellation-payments/{id}/refund-evidence', getAdminCancellationPaymentRefundEvidence)
route.post('/admin/cancellation-payments/{id}/retry', postAdminCancellationPaymentRetry).rateLimit(60, 'minute')
route.get('/admin/connect-transfer-balance', getAdminConnectTransferBalance)
route.get('/admin/wallet-transfers', getAdminWalletTransfers)
route.get('/admin/destination-settlements', getAdminDestinationSettlements)
route.post('/admin/destination-settlements/{id}/recheck', postAdminDestinationSettlementRecheck).rateLimit(60, 'minute')
route.post('/admin/wallet-transfers/{id}/recheck', postAdminWalletTransferRecheck).rateLimit(60, 'minute')
route.get('/admin/dine-refunds', getAdminDineRefunds)
route.post('/admin/dine-refunds/{id}/recheck', postAdminDineRefundRecheck).rateLimit(60, 'minute')
route.post('/admin/dine-refunds/{id}/settled', postAdminDineRefundSettled).rateLimit(60, 'minute')
route.get('/admin/payment-reversals', getAdminPaymentReversals)
route.post('/admin/payment-reversals/{id}/handled', postAdminPaymentReversalHandled).rateLimit(60, 'minute')
route.get('/admin/courier-coverage', getAdminCourierCoverage)
route.get('/admin/courier-invitations', getAdminCourierInvitations)
route.post('/admin/courier-invitations', postAdminCourierInvitations).rateLimit(60, 'minute')
route.get('/admin/courier-invitations/{id}/link', getAdminCourierInvitationLink)
route.post('/admin/courier-invitations/{id}/revoke', postAdminCourierInvitationRevoke).rateLimit(60, 'minute')
route.get('/admin/markets', getAdminMarkets)
route.post('/admin/markets/{id}/orders', postAdminMarketOrders).rateLimit(60, 'minute')
route.post('/admin/delivery-assignments/{id}/release', postAdminDeliveryAssignmentRelease).rateLimit(60, 'minute')
route.post('/admin/courier-coverage/{courier}/{market}', postAdminCourierCoverage).rateLimit(60, 'minute')
route.get('/admin/issues', getAdminIssues)
route.get('/admin/issues/{id}/settlement', getAdminIssueSettlement)
route.post('/admin/issues/{id}/settlement/resolve', postAdminIssueSettlementResolve).rateLimit(60, 'minute')
route.post('/admin/issues/{id}/decide', postAdminIssueDecide).rateLimit(60, 'minute')
route.post('/admin/issues/{id}/recheck', postAdminIssueRecheck).rateLimit(60, 'minute')
route.get('/admin/review-flags', getAdminReviewFlags)
route.post('/admin/review-flags/{id}/decide', postAdminReviewFlagDecide).rateLimit(60, 'minute')
route.get('/admin/review-holds', getAdminReviewHolds)
route.post('/admin/review-holds/{id}/decide', postAdminReviewHoldDecide).rateLimit(60, 'minute')
route.post('/admin/marketplace-config', postAdminMarketplaceConfig).rateLimit(60, 'minute')
route.get('/admin/impersonation/users', getAdminImpersonationUsers)
route.post('/admin/impersonation/start', postAdminImpersonationStart).rateLimit(15, 'minute')
route.post('/admin/impersonation/stop', postAdminImpersonationStop).rateLimit(30, 'minute')
