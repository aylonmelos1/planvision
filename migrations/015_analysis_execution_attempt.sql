ALTER TABLE analyses
  ADD COLUMN IF NOT EXISTS execution_attempt INTEGER NOT NULL DEFAULT 0;

-- Recover retry generations recorded before this column existed.
UPDATE analyses AS analysis
SET execution_attempt = retry_events.retry_number
FROM (
  SELECT analysis_id,
         MAX((payload->>'retryNumber')::INTEGER) AS retry_number
  FROM analysis_dossier_events
  WHERE event_type = 'analysis_retry_requested'
    AND payload->>'retryNumber' ~ '^[0-9]+$'
  GROUP BY analysis_id
) AS retry_events
WHERE analysis.id = retry_events.analysis_id
  AND analysis.execution_attempt < retry_events.retry_number;
