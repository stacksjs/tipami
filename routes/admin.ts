import { route } from '@stacksjs/router'
import { getAdminCourierCoverage, getAdminCourierInvitationLink, getAdminCourierInvitations, getAdminDeliveryIssues, getAdminGuards, getAdminListingDetails, getAdminListingMerge, getAdminListings, getAdminMarketplaceOverview, getAdminMarkets, getAdminReviewFlags, getAdminReviewHolds, getClaims, postAdminCourierCoverage, postAdminCourierInvitationRevoke, postAdminCourierInvitations, postAdminDeliveryAssignmentRelease, postAdminDeliveryIssueCancel, postAdminDeliveryIssueRetry, postAdminDeliveryIssueRetryRefund, postAdminListingAction, postAdminListingDetails, postAdminListingMerge, postAdminMarketOrders, postAdminMarketplaceConfig, postAdminRestaurantHandoverRecover, postAdminReviewFlagDecide, postAdminReviewHoldDecide, postClaimDecision } from '../app/Actions/Admin/endpoints'
import { getAdminCancellationPaymentRefundEvidence, getAdminCancellationPayments, getAdminCancellationPaymentsByOrder, getAdminConnectTransferBalance, getAdminDestinationSettlements, getAdminDineRefunds, getAdminFarmBoxHolds, getAdminIssueSettlement, getAdminIssues, getAdminUnplacedGroupPayments, getAdminWalletTransfers, postAdminCancellationPaymentRetry, postAdminDestinationSettlementRecheck, postAdminDineRefundRecheck, postAdminIssueDecide, postAdminIssueRecheck, postAdminIssueSettlementResolve, postAdminWalletTransferRecheck } from '../app/Actions/Admin/money-endpoints'

/**
 * Operations console.
 *
 * The `/admin` operations console: listings, delivery issues, money checks, couriers and markets, claims and moderation.
 *
 * Mounted under `/api` by app/Routes.ts. The handlers are in app/Actions/Admin/endpoints.ts, app/Actions/Admin/money-endpoints.ts.
 */

route.get('/claims', getClaims)
route.post('/claims/{id}/{decision}', postClaimDecision)
route.get('/admin/marketplace-overview', getAdminMarketplaceOverview)
route.get('/admin/guards', getAdminGuards)
route.get('/admin/listings', getAdminListings)
route.get('/admin/listings/{slug}/details', getAdminListingDetails)
route.post('/admin/listings/{slug}/details', postAdminListingDetails)
route.get('/admin/listings/{slug}/merge', getAdminListingMerge)
route.post('/admin/listings/{slug}/merge', postAdminListingMerge)
route.post('/admin/listings/{slug}/{action}', postAdminListingAction)
route.get('/admin/delivery-issues', getAdminDeliveryIssues)
route.post('/admin/restaurant-handovers/{id}/recover', postAdminRestaurantHandoverRecover)
route.post('/admin/delivery-issues/{stop}/retry', postAdminDeliveryIssueRetry)
route.post('/admin/delivery-issues/{stop}/cancel', postAdminDeliveryIssueCancel)
route.post('/admin/delivery-issues/{stop}/retry-refund', postAdminDeliveryIssueRetryRefund)
route.get('/admin/farm-box-holds', getAdminFarmBoxHolds)
route.get('/admin/unplaced-group-payments', getAdminUnplacedGroupPayments)
route.get('/admin/cancellation-payments', getAdminCancellationPayments)
route.get('/admin/cancellation-payments/by-order/{id}', getAdminCancellationPaymentsByOrder)
route.get('/admin/cancellation-payments/{id}/refund-evidence', getAdminCancellationPaymentRefundEvidence)
route.post('/admin/cancellation-payments/{id}/retry', postAdminCancellationPaymentRetry)
route.get('/admin/connect-transfer-balance', getAdminConnectTransferBalance)
route.get('/admin/wallet-transfers', getAdminWalletTransfers)
route.get('/admin/destination-settlements', getAdminDestinationSettlements)
route.post('/admin/destination-settlements/{id}/recheck', postAdminDestinationSettlementRecheck)
route.post('/admin/wallet-transfers/{id}/recheck', postAdminWalletTransferRecheck)
route.get('/admin/dine-refunds', getAdminDineRefunds)
route.post('/admin/dine-refunds/{id}/recheck', postAdminDineRefundRecheck)
route.get('/admin/courier-coverage', getAdminCourierCoverage)
route.get('/admin/courier-invitations', getAdminCourierInvitations)
route.post('/admin/courier-invitations', postAdminCourierInvitations)
route.get('/admin/courier-invitations/{id}/link', getAdminCourierInvitationLink)
route.post('/admin/courier-invitations/{id}/revoke', postAdminCourierInvitationRevoke)
route.get('/admin/markets', getAdminMarkets)
route.post('/admin/markets/{id}/orders', postAdminMarketOrders)
route.post('/admin/delivery-assignments/{id}/release', postAdminDeliveryAssignmentRelease)
route.post('/admin/courier-coverage/{courier}/{market}', postAdminCourierCoverage)
route.get('/admin/issues', getAdminIssues)
route.get('/admin/issues/{id}/settlement', getAdminIssueSettlement)
route.post('/admin/issues/{id}/settlement/resolve', postAdminIssueSettlementResolve)
route.post('/admin/issues/{id}/decide', postAdminIssueDecide)
route.post('/admin/issues/{id}/recheck', postAdminIssueRecheck)
route.get('/admin/review-flags', getAdminReviewFlags)
route.post('/admin/review-flags/{id}/decide', postAdminReviewFlagDecide)
route.get('/admin/review-holds', getAdminReviewHolds)
route.post('/admin/review-holds/{id}/decide', postAdminReviewHoldDecide)
route.post('/admin/marketplace-config', postAdminMarketplaceConfig)
