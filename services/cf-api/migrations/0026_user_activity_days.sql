-- Daily activity facts for exact retention cohorts (D1/D7/D30).
-- user_activity_days is written (INSERT OR IGNORE) from
-- UserRepository.updateLastActive, which the bot activity tracker
-- already calls debounced per active user.
CREATE TABLE IF NOT EXISTS user_activity_days (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  PRIMARY KEY (user_id, day)
);

CREATE INDEX IF NOT EXISTS idx_user_activity_days_day ON user_activity_days(day);
