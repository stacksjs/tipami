-- Whether a Co-op Pass subscription stops at the end of the period already paid
-- for. Stripe says so with every subscription, and the account page needs it to
-- tell "renews on" from "ends on".
ALTER TABLE membership_passes ADD COLUMN cancel_at_period_end INTEGER NOT NULL DEFAULT 0;
