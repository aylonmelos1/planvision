CREATE TABLE IF NOT EXISTS analysis_dossier_events (
  id BIGSERIAL PRIMARY KEY,
  analysis_id UUID NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
  sequence_number INTEGER NOT NULL CHECK (sequence_number > 0),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'analysis_created','pipeline_result_recorded','human_review_action',
    'analysis_approved','analysis_failed'
  )),
  actor_user_id UUID REFERENCES access_users(id) ON DELETE SET NULL,
  target_type TEXT CHECK (target_type IS NULL OR target_type IN ('finding','candidate')),
  target_id TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (analysis_id, sequence_number)
);

CREATE INDEX IF NOT EXISTS analysis_dossier_events_order_idx
  ON analysis_dossier_events(analysis_id, sequence_number);

CREATE OR REPLACE FUNCTION prevent_analysis_dossier_event_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'analysis dossier events are append-only';
END;
$$;

DROP TRIGGER IF EXISTS analysis_dossier_events_no_update ON analysis_dossier_events;
CREATE TRIGGER analysis_dossier_events_no_update
  BEFORE UPDATE ON analysis_dossier_events
  FOR EACH ROW EXECUTE FUNCTION prevent_analysis_dossier_event_update();
