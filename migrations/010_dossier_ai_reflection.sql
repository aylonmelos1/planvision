ALTER TABLE analysis_dossier_events
  DROP CONSTRAINT IF EXISTS analysis_dossier_events_event_type_check;

ALTER TABLE analysis_dossier_events
  ADD CONSTRAINT analysis_dossier_events_event_type_check CHECK (event_type IN (
    'analysis_created','pipeline_result_recorded','human_review_action',
    'analysis_approved','analysis_failed','ai_reflection_generated'
  ));
