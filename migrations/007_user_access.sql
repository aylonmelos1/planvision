CREATE TABLE IF NOT EXISTS access_permission_catalog (
  permission_key TEXT PRIMARY KEY,
  permission_group TEXT NOT NULL,
  label TEXT NOT NULL,
  delegable BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO access_permission_catalog(permission_key,permission_group,label,delegable) VALUES
  ('analyses.create','analysis','Criar análises',TRUE),
  ('analyses.read_own','analysis','Ver as próprias análises',TRUE),
  ('analyses.read_team','analysis','Ver análises da equipe',TRUE),
  ('analyses.read_all','analysis','Ver todas as análises',FALSE),
  ('analyses.review_own','analysis','Conferir as próprias análises',TRUE),
  ('analyses.review_team','analysis','Conferir análises da equipe',TRUE),
  ('analyses.review_all','analysis','Conferir todas as análises',FALSE),
  ('library.read','library','Consultar a biblioteca',TRUE),
  ('library.write','library','Editar a biblioteca',TRUE),
  ('admin.settings','administration','Gerenciar configurações',FALSE),
  ('admin.users','administration','Gerenciar usuários da equipe',TRUE),
  ('access.delegate','administration','Delegar permissões que possui',TRUE),
  ('learning.read','administration','Consultar dados de aprendizado',FALSE)
ON CONFLICT (permission_key) DO UPDATE SET
  permission_group=EXCLUDED.permission_group,
  label=EXCLUDED.label,
  delegable=EXCLUDED.delegable;

CREATE TABLE IF NOT EXISTS access_users (
  id UUID PRIMARY KEY,
  username TEXT NOT NULL,
  username_normalized TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  manager_user_id UUID REFERENCES access_users(id) ON DELETE SET NULL,
  created_by_user_id UUID REFERENCES access_users(id) ON DELETE SET NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  superadmin BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (manager_user_id IS NULL OR manager_user_id <> id)
);

CREATE INDEX IF NOT EXISTS access_users_manager_idx ON access_users(manager_user_id) WHERE active=TRUE;

CREATE TABLE IF NOT EXISTS access_user_permission_grants (
  user_id UUID NOT NULL REFERENCES access_users(id) ON DELETE CASCADE,
  permission_key TEXT NOT NULL REFERENCES access_permission_catalog(permission_key),
  can_delegate BOOLEAN NOT NULL DEFAULT FALSE,
  granted_by_user_id UUID REFERENCES access_users(id) ON DELETE SET NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id, permission_key)
);

CREATE TABLE IF NOT EXISTS access_sessions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES access_users(id) ON DELETE CASCADE,
  token_hash CHAR(64) NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ,
  CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS access_sessions_user_active_idx
  ON access_sessions(user_id,expires_at DESC) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS access_audit_events (
  id BIGSERIAL PRIMARY KEY,
  actor_user_id UUID REFERENCES access_users(id) ON DELETE SET NULL,
  target_user_id UUID REFERENCES access_users(id) ON DELETE SET NULL,
  action TEXT NOT NULL CHECK (action IN ('user_created','user_enabled','user_disabled','permission_granted','permission_revoked','session_started','session_ended')),
  permission_key TEXT REFERENCES access_permission_catalog(permission_key),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS access_audit_events_target_idx ON access_audit_events(target_user_id,id DESC);

ALTER TABLE analyses
  ADD COLUMN IF NOT EXISTS owner_user_id UUID REFERENCES access_users(id) ON DELETE SET NULL;

ALTER TABLE review_history
  ADD COLUMN IF NOT EXISTS actor_user_id UUID REFERENCES access_users(id) ON DELETE SET NULL;

ALTER TABLE review_feedback
  ADD COLUMN IF NOT EXISTS actor_user_id UUID REFERENCES access_users(id) ON DELETE SET NULL;
