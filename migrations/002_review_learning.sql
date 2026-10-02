ALTER TABLE review_history
  ADD COLUMN IF NOT EXISTS discarded BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS review_feedback (
  id UUID PRIMARY KEY,
  analysis_id UUID NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
  history_id BIGINT,
  action TEXT NOT NULL CHECK (action IN (
    'accept', 'reject', 'move', 'resize', 'reclassify',
    'classify_candidate', 'reject_candidate', 'add'
  )),
  target_type TEXT NOT NULL CHECK (target_type IN ('finding', 'candidate')),
  target_id TEXT NOT NULL,
  sheet_id UUID,
  page_number INTEGER CHECK (page_number IS NULL OR page_number > 0),
  finding_id UUID,
  candidate_id TEXT,
  label TEXT NOT NULL CHECK (label IN (
    'class_confirmed', 'class_corrected', 'false_positive',
    'localization_corrected', 'manual_positive'
  )),
  proposed_item_id TEXT,
  confirmed_item_id TEXT,
  rejected_item_id TEXT,
  proposed_bbox JSONB,
  corrected_bbox JSONB,
  features JSONB NOT NULL DEFAULT '{}'::jsonb,
  catalog_version TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  provider TEXT,
  model_choice TEXT,
  model_confidence REAL,
  class_support REAL,
  effective BOOLEAN NOT NULL DEFAULT TRUE,
  discarded BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE review_feedback
  ADD COLUMN IF NOT EXISTS sheet_id UUID,
  ADD COLUMN IF NOT EXISTS page_number INTEGER CHECK (page_number IS NULL OR page_number > 0);

CREATE INDEX IF NOT EXISTS review_feedback_effective_idx
  ON review_feedback(analysis_id, target_type, target_id, created_at DESC)
  WHERE effective = TRUE AND discarded = FALSE;
CREATE INDEX IF NOT EXISTS review_feedback_dataset_idx
  ON review_feedback(analysis_id, label, created_at DESC);
