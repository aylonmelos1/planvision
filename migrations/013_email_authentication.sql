ALTER TABLE access_users
  ADD COLUMN IF NOT EXISTS email TEXT,
  ADD COLUMN IF NOT EXISTS email_normalized TEXT,
  ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS registration_status TEXT NOT NULL DEFAULT 'approved';

ALTER TABLE access_users
  DROP CONSTRAINT IF EXISTS access_users_registration_status_check;
ALTER TABLE access_users
  ADD CONSTRAINT access_users_registration_status_check
  CHECK (registration_status IN ('pending','approved','rejected'));

CREATE UNIQUE INDEX IF NOT EXISTS access_users_email_normalized_uq
  ON access_users(email_normalized) WHERE email_normalized IS NOT NULL;

CREATE INDEX IF NOT EXISTS access_users_registration_pending_idx
  ON access_users(created_at,id) WHERE registration_status='pending';

CREATE TABLE IF NOT EXISTS auth_challenges (
  id UUID PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('registration','login','email_update')),
  user_id UUID REFERENCES access_users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  email_normalized TEXT NOT NULL,
  username TEXT,
  display_name TEXT,
  password_hash TEXT,
  code_hash CHAR(64) NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CHECK (expires_at > created_at),
  CHECK (
    (purpose='registration' AND user_id IS NULL AND username IS NOT NULL AND display_name IS NOT NULL AND password_hash IS NOT NULL)
    OR (purpose IN ('login','email_update') AND user_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS auth_challenges_user_created_idx
  ON auth_challenges(user_id,created_at DESC) WHERE consumed_at IS NULL;
CREATE INDEX IF NOT EXISTS auth_challenges_expiry_idx ON auth_challenges(expires_at);

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  action TEXT NOT NULL,
  bucket_hash CHAR(64) NOT NULL,
  window_started_at TIMESTAMPTZ NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(action,bucket_hash)
);

ALTER TABLE access_audit_events
  DROP CONSTRAINT IF EXISTS access_audit_events_action_check;
ALTER TABLE access_audit_events
  ADD CONSTRAINT access_audit_events_action_check
  CHECK (action IN (
    'user_created','user_enabled','user_disabled','permission_granted','permission_revoked',
    'session_started','session_ended','profile_updated','password_changed','superadmin_recovered',
    'registration_approved','registration_rejected','email_updated'
  ));
