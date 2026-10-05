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
    'password_changed'
  ));

ALTER TABLE analysis_dossier_events
  DROP CONSTRAINT IF EXISTS analysis_dossier_events_event_type_check;

ALTER TABLE analysis_dossier_events
  ADD CONSTRAINT analysis_dossier_events_event_type_check CHECK (event_type IN (
    'analysis_created',
    'analysis_execution_started',
    'pipeline_result_recorded',
    'human_review_action',
    'analysis_approved',
    'analysis_failed',
    'ai_reflection_generated',
    'reports_generated'
  ));
