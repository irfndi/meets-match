-- Partial indexes for the cron-job queries so they stop scanning whole
-- tables (Workers Free D1 rows-read budget: 1.5M rows/7d at ~363 rows/query).

-- DLQ health check + pending-notification sweep (cf-worker, every 15 min):
-- the old COUNT scanned every notification row; these partial indexes touch
-- only rows in the status being counted.
CREATE INDEX IF NOT EXISTS idx_notifications_dlq_at
ON notifications(dlq_at)
WHERE status = 'dlq';

CREATE INDEX IF NOT EXISTS idx_notifications_pending_created
ON notifications(created_at)
WHERE status = 'pending';

-- Birthday job: active users whose birth date matches today's MM-DD.
CREATE INDEX IF NOT EXISTS idx_users_birthday_active
ON users(substr(birth_date, 6, 5))
WHERE is_active = 1 AND birth_date IS NOT NULL;

-- Cleanup job: stale pending-like expiry (user1/user2 sides) and inactive
-- profile hiding.
CREATE INDEX IF NOT EXISTS idx_matches_user1_like_updated
ON matches(updated_at)
WHERE user1_action = 'like' AND user2_action = 'none';

CREATE INDEX IF NOT EXISTS idx_matches_user2_like_updated
ON matches(updated_at)
WHERE user2_action = 'like' AND user1_action = 'none';

CREATE INDEX IF NOT EXISTS idx_users_inactive_hide
ON users(last_active)
WHERE hidden_from_matches = 0;

-- Reengagement nearby-count query groups eligible users by gender.
CREATE INDEX IF NOT EXISTS idx_users_active_pool_gender
ON users(gender)
WHERE is_active = 1 AND is_profile_complete = 1;
