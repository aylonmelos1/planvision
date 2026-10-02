CREATE INDEX IF NOT EXISTS review_feedback_human_examples_idx
  ON review_feedback(confirmed_item_id, created_at DESC, id DESC)
  WHERE confirmed_item_id IS NOT NULL
    AND label IN ('class_confirmed', 'class_corrected', 'localization_corrected', 'manual_positive')
    AND effective = TRUE
    AND discarded = FALSE;
