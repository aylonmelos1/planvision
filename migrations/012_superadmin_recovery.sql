-- Break-glass password recovery is performed by the local operator CLI only.
-- The event is append-only at the application layer and records no credentials.
ALTER TABLE access_audit_events
  DROP CONSTRAINT IF EXISTS access_audit_events_action_check;

ALTER TABLE access_audit_events
  ADD CONSTRAINT access_audit_events_action_check
  CHECK (action IN (
    'user_created',
    'user_enabled',
    'user_disabled',
    'permission_granted',
    'permission_revoked',
    'session_started',
    'session_ended',
    'profile_updated',
    'password_changed',
    'superadmin_recovered'
  ));
