-- Motivos opcionais da decisão humana de descarte. Guardados no estado atual
-- para a interface e no evento de feedback para auditoria e aprendizado.
ALTER TABLE findings
  ADD COLUMN IF NOT EXISTS discard_reason_code TEXT,
  ADD COLUMN IF NOT EXISTS discard_reason_note TEXT;

ALTER TABLE analysis_candidates
  ADD COLUMN IF NOT EXISTS discard_reason_code TEXT,
  ADD COLUMN IF NOT EXISTS discard_reason_note TEXT;

ALTER TABLE review_feedback
  ADD COLUMN IF NOT EXISTS discard_reason_code TEXT,
  ADD COLUMN IF NOT EXISTS discard_reason_note TEXT;

ALTER TABLE findings DROP CONSTRAINT IF EXISTS findings_discard_reason_code_check;
ALTER TABLE findings ADD CONSTRAINT findings_discard_reason_code_check
  CHECK (discard_reason_code IS NULL OR discard_reason_code IN (
    'not_security_item','outside_plan_area','duplicate','detection_artifact',
    'wrong_class','uncertain','other'
  ));

ALTER TABLE analysis_candidates DROP CONSTRAINT IF EXISTS analysis_candidates_discard_reason_code_check;
ALTER TABLE analysis_candidates ADD CONSTRAINT analysis_candidates_discard_reason_code_check
  CHECK (discard_reason_code IS NULL OR discard_reason_code IN (
    'not_security_item','outside_plan_area','duplicate','detection_artifact',
    'wrong_class','uncertain','other'
  ));

ALTER TABLE review_feedback DROP CONSTRAINT IF EXISTS review_feedback_discard_reason_code_check;
ALTER TABLE review_feedback ADD CONSTRAINT review_feedback_discard_reason_code_check
  CHECK (discard_reason_code IS NULL OR discard_reason_code IN (
    'not_security_item','outside_plan_area','duplicate','detection_artifact',
    'wrong_class','uncertain','other'
  ));

CREATE INDEX IF NOT EXISTS review_feedback_discard_reason_idx
  ON review_feedback(discard_reason_code, created_at DESC)
  WHERE discard_reason_code IS NOT NULL;
