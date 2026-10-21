CREATE TABLE IF NOT EXISTS analysis_ai_usage (
  id BIGSERIAL PRIMARY KEY,
  analysis_id UUID NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens BIGINT CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens BIGINT CHECK (output_tokens IS NULL OR output_tokens >= 0),
  latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
  success BOOLEAN NOT NULL,
  from_cache BOOLEAN NOT NULL DEFAULT FALSE,
  estimated_cost_usd NUMERIC(18, 9),
  cost_status TEXT NOT NULL CHECK (cost_status IN ('estimated', 'not_configured', 'tokens_unknown', 'cache_zero')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS analysis_ai_usage_analysis_created_idx
  ON analysis_ai_usage (analysis_id, created_at, id);

CREATE INDEX IF NOT EXISTS analysis_ai_usage_created_idx
  ON analysis_ai_usage (created_at, analysis_id);
