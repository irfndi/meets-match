-- Referral bonus is granted when the referred user completes their
-- profile (see UserRepository.applyReferral/update). This flag makes
-- the completion-time grant exactly-once per referred user.
ALTER TABLE users ADD COLUMN referral_bonus_granted INTEGER NOT NULL DEFAULT 0;
