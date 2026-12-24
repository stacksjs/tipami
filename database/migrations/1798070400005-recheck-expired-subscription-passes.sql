-- Passes the clock marked expired while their Stripe subscription may still be
-- billing. As active they give no benefits past their period, and the next
-- housekeeping run asks Stripe what became of each (syncOverduePasses in
-- app/Actions/Loyalty/membership-pass.ts).
UPDATE "membership_passes" SET "status" = 'active'
WHERE "status" = 'expired' AND "stripe_subscription_id" IS NOT NULL;
