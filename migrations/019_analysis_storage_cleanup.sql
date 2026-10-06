-- This outbox intentionally has no foreign key to analyses: its row must
-- survive the analysis cascade until the associated files are removed.
CREATE TABLE IF NOT EXISTS analysis_storage_cleanup (
  analysis_id UUID PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
