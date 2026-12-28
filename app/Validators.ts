import { defineValidators } from '@stacksjs/validation'

/**
 * Application validator aliases (merges over framework defaults in
 * `storage/framework/defaults/app/Validators.ts`).
 */
export default defineValidators({
  'email': 'NormalizedEmail',
  'positive-id': 'PositiveIntId',
  'trimmed-text': 'TrimmedText',
  'business-type': 'BusinessType',
  'website-url': 'WebsiteUrl',
  'party-size': 'PartySize',
  'star-rating': 'StarRating',
  'waitlist-status': 'WaitlistStatus',
  'reservation-status': 'ReservationStatus',
  'csa-cadence': 'CsaCadence',
  'csa-action': 'CsaAction',
  'courier-vehicle-type': 'CourierVehicleType',
  'push-device-token': 'PushDeviceToken',
  'group-order-status': 'GroupOrderStatus',
  'stop-action': 'StopAction',
  'promo-code': 'PromoCode',
  'review-flag-decision': 'ReviewFlagDecision',
  'review-hold-decision': 'ReviewHoldDecision',
  'listing-action': 'ListingAction',
  'order-issue-category': 'OrderIssueCategory',
  'order-issue-decision': 'OrderIssueDecision',
  'refund-settler': 'RefundSettler',
  'dine-split-mode': 'DineSplitMode',
  'media-kind': 'MediaKind',
  'surplus-pickup-operation': 'SurplusPickupOperation',
  'dine-share-close-mode': 'DineShareCloseMode',
})
