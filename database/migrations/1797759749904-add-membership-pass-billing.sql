-- A Co-op Pass is a Stripe subscription. Each checkout gets its own row, so
-- the Checkout Session and the Stripe customer it creates are recorded next to
-- the pass they pay for, and a subscription can back exactly one pass.
ALTER TABLE membership_passes ADD COLUMN stripe_checkout_id TEXT;
ALTER TABLE membership_passes ADD COLUMN stripe_customer_id TEXT;

-- Passes switched on without a subscription were never paid for.
UPDATE membership_passes SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
WHERE status = 'active' AND (stripe_subscription_id IS NULL OR stripe_subscription_id = '');

CREATE UNIQUE INDEX membership_passes_subscription_unique ON membership_passes (stripe_subscription_id)
WHERE stripe_subscription_id IS NOT NULL AND stripe_subscription_id != '';
CREATE UNIQUE INDEX membership_passes_checkout_unique ON membership_passes (stripe_checkout_id)
WHERE stripe_checkout_id IS NOT NULL;
