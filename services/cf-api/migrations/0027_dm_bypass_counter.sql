-- Premium+ daily DM bypass counter (was a racy bot-side KV counter).
-- Enforced server-side in UserRepository.useDMCredit/getDMStatus.
ALTER TABLE users ADD COLUMN daily_dm_bypass_used INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN daily_dm_bypass_reset_at TEXT;
