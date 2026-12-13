-- Perf indexes for the match-pool and match-list hot paths.
--
-- 1. Match pool (MatchRepository.getPotentialMatches): scans users with
--    is_active=1 AND is_profile_complete=1 AND hidden_from_matches=0,
--    optionally filtered by gender/age. A partial covering index lets
--    SQLite walk only eligible rows (gender, age) instead of the whole
--    users table, and satisfies gender/age equality/range probes.
CREATE INDEX IF NOT EXISTS idx_users_match_pool
ON users(gender, age)
WHERE is_active = 1 AND is_profile_complete = 1 AND hidden_from_matches = 0;

-- 2. Match list (MatchRepository.getList): user1_id = ? OR user2_id = ?
--    ORDER BY created_at DESC LIMIT ?. Per-side (userX, created_at)
--    indexes narrow each side of the OR to that user's rows; verified
--    EXPLAIN QUERY PLAN still sorts via a temp b-tree (multi-index OR
--    over the older single-column indexes), so ordering is not free —
--    the win is row narrowing, not ordered output.
CREATE INDEX IF NOT EXISTS idx_matches_user1_created
ON matches(user1_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_matches_user2_created
ON matches(user2_id, created_at DESC);
