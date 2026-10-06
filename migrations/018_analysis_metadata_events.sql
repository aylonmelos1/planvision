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
    'analysis_retry_requested',
    'ai_reflection_generated',
    'reports_generated',
    'analysis_metadata_updated'
  ));
