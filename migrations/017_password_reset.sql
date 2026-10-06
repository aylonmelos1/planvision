ALTER TABLE auth_challenges
  DROP CONSTRAINT IF EXISTS auth_challenges_purpose_check;

ALTER TABLE auth_challenges
  ADD CONSTRAINT auth_challenges_purpose_check
  CHECK (purpose IN ('registration','login','email_update','password_reset'));

ALTER TABLE auth_challenges
  DROP CONSTRAINT IF EXISTS auth_challenges_check1;

ALTER TABLE auth_challenges
  ADD CONSTRAINT auth_challenges_user_purpose_check
  CHECK (
    (purpose='registration' AND user_id IS NULL AND username IS NOT NULL AND display_name IS NOT NULL AND password_hash IS NOT NULL)
    OR (purpose IN ('login','email_update') AND user_id IS NOT NULL)
    OR purpose='password_reset'
  );
