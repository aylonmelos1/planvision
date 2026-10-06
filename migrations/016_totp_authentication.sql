ALTER TABLE access_users
  ADD COLUMN IF NOT EXISTS totp_secret_ciphertext BYTEA,
  ADD COLUMN IF NOT EXISTS totp_secret_iv BYTEA,
  ADD COLUMN IF NOT EXISTS totp_secret_auth_tag BYTEA,
  ADD COLUMN IF NOT EXISTS totp_pending_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS totp_enabled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS totp_last_used_step BIGINT,
  ADD COLUMN IF NOT EXISTS totp_version INTEGER NOT NULL DEFAULT 0;

ALTER TABLE access_users
  DROP CONSTRAINT IF EXISTS access_users_totp_secret_components_check;
ALTER TABLE access_users
  ADD CONSTRAINT access_users_totp_secret_components_check CHECK (
    ((totp_secret_ciphertext IS NULL AND totp_secret_iv IS NULL AND totp_secret_auth_tag IS NULL)
      OR (totp_secret_ciphertext IS NOT NULL AND totp_secret_iv IS NOT NULL AND totp_secret_auth_tag IS NOT NULL))
    AND (totp_enabled_at IS NULL OR totp_secret_ciphertext IS NOT NULL)
    AND (totp_pending_expires_at IS NULL OR (totp_enabled_at IS NULL AND totp_secret_ciphertext IS NOT NULL))
  );

ALTER TABLE auth_challenges
  ADD COLUMN IF NOT EXISTS method TEXT NOT NULL DEFAULT 'email',
  ADD COLUMN IF NOT EXISTS totp_version INTEGER;

ALTER TABLE auth_challenges
  DROP CONSTRAINT IF EXISTS auth_challenges_method_check;
ALTER TABLE auth_challenges
  ADD CONSTRAINT auth_challenges_method_check CHECK (
    method IN ('email','totp') AND (purpose='login' OR method='email')
  );

CREATE TABLE IF NOT EXISTS access_totp_recovery_codes (
  user_id UUID NOT NULL REFERENCES access_users(id) ON DELETE CASCADE,
  code_hash CHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  used_at TIMESTAMPTZ,
  PRIMARY KEY(user_id,code_hash)
);

CREATE INDEX IF NOT EXISTS access_totp_recovery_codes_available_idx
  ON access_totp_recovery_codes(user_id,created_at) WHERE used_at IS NULL;

ALTER TABLE access_audit_events
  DROP CONSTRAINT IF EXISTS access_audit_events_action_check;
ALTER TABLE access_audit_events
  ADD CONSTRAINT access_audit_events_action_check CHECK (action IN (
    'user_created','user_enabled','user_disabled','permission_granted','permission_revoked',
    'session_started','session_ended','profile_updated','password_changed','superadmin_recovered',
    'registration_approved','registration_rejected','email_updated',
    'totp_enabled','totp_disabled','totp_recovery_used'
  ));
