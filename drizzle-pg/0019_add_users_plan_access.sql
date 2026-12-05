-- Migration 0019: users.plan_status / plan_checked_at / plan_detail
--
-- The paid-access gate (owner, Dec 5: "a client gets access only if they paid").
-- One client, one plan record, written by the same resolver at sign-in and on
-- every Studio entry:
--
--   plan_status     'active' | 'inactive' | 'unverified' | 'exempt'
--                   Default is 'unverified' — NOT 'active' and NOT 'inactive'.
--                   A row that has never been checked has not been paid for and
--                   has not been refused; saying either would be a guess, and
--                   the gate never locks anybody out on a guess.
--   plan_checked_at when Stripe (or the exemption rule) last answered for this
--                   account. NULL means "never checked".
--   plan_detail     WHY that status — the subscription id that proved it, or the
--                   exact cause when it could not be proved ('stripe_key_missing',
--                   'stripe_unreachable: <message>', 'no_subscription', …).
--                   A failure that cannot name its cause cannot be fixed.
--
-- Existing rows land on 'unverified' (the column default), which keeps every
-- current account exactly where it is today until its next sign-in resolves it.
ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_status TEXT NOT NULL DEFAULT 'unverified';
ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_checked_at TIMESTAMP;
ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_detail TEXT;

CREATE INDEX IF NOT EXISTS idx_users_plan_status ON users(plan_status);
