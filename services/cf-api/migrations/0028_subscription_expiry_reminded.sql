-- Tracks the 3-day subscription-expiry reminder so the daily
-- subscriptionReminders job sends it exactly once per subscription.
ALTER TABLE users ADD COLUMN subscription_expiry_reminded_at TEXT;
