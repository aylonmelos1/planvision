CREATE TABLE IF NOT EXISTS runtime_settings (
  setting_key TEXT PRIMARY KEY,
  value_json JSONB,
  secret_ciphertext BYTEA,
  secret_iv BYTEA,
  secret_auth_tag BYTEA,
  secret_cleared BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT runtime_settings_shape CHECK (
    (value_json IS NOT NULL AND secret_ciphertext IS NULL AND secret_iv IS NULL AND secret_auth_tag IS NULL AND secret_cleared=FALSE)
    OR
    (value_json IS NULL AND (
      (secret_ciphertext IS NOT NULL AND secret_iv IS NOT NULL AND secret_auth_tag IS NOT NULL AND secret_cleared=FALSE)
      OR (secret_ciphertext IS NULL AND secret_iv IS NULL AND secret_auth_tag IS NULL AND secret_cleared=TRUE)
    ))
  )
);

CREATE INDEX IF NOT EXISTS runtime_settings_updated_at_idx ON runtime_settings(updated_at DESC);
