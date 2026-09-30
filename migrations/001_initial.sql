CREATE TABLE IF NOT EXISTS analyses (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  status TEXT NOT NULL,
  progress_stage TEXT NOT NULL,
  progress_percent INTEGER NOT NULL DEFAULT 0,
  requires_review BOOLEAN NOT NULL DEFAULT TRUE,
  error_code TEXT,
  error_message TEXT,
  catalog_version TEXT NOT NULL,
  active_item_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  warnings JSONB NOT NULL DEFAULT '[]'::jsonb,
  provider TEXT NOT NULL DEFAULT 'baseline-vector-cv',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS analysis_pages (
  id UUID PRIMARY KEY,
  analysis_id UUID NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
  page_number INTEGER NOT NULL,
  width_pt NUMERIC NOT NULL,
  height_pt NUMERIC NOT NULL,
  rotation INTEGER NOT NULL DEFAULT 0,
  sheet_type TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  count_region JSONB,
  excluded_regions JSONB NOT NULL DEFAULT '[]'::jsonb,
  preview_path TEXT,
  UNIQUE (analysis_id, page_number)
);

CREATE TABLE IF NOT EXISTS catalog_items (
  id TEXT PRIMARY KEY,
  catalog_version TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  unit TEXT NOT NULL,
  measurement_type TEXT NOT NULL,
  aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
  reference_page INTEGER,
  active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS findings (
  id UUID PRIMARY KEY,
  analysis_id UUID NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
  page_id UUID NOT NULL REFERENCES analysis_pages(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES catalog_items(id),
  bbox JSONB NOT NULL,
  source TEXT NOT NULL,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  confidence TEXT NOT NULL,
  review_status TEXT NOT NULL DEFAULT 'suggested',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Candidatos são mantidos separados das ocorrências classificadas. Assim,
-- um símbolo visualmente encontrado mas ainda não associado ao catálogo não
-- desaparece do resultado e pode ser resolvido durante a conferência.
CREATE TABLE IF NOT EXISTS analysis_candidates (
  id UUID PRIMARY KEY,
  analysis_id UUID NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
  page_id UUID NOT NULL REFERENCES analysis_pages(id) ON DELETE CASCADE,
  candidate_id TEXT NOT NULL,
  bbox JSONB NOT NULL,
  context_bbox JSONB,
  status TEXT NOT NULL,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  alternatives JSONB NOT NULL DEFAULT '[]'::jsonb,
  selected_item_id TEXT REFERENCES catalog_items(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (analysis_id, candidate_id)
);

CREATE TABLE IF NOT EXISTS review_events (
  id BIGSERIAL PRIMARY KEY,
  analysis_id UUID NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
  finding_id UUID,
  action TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Histórico transacional da conferência. Cada entrada guarda o estado antes
-- e depois da ação para que a revisão possa ser desfeita sem depender do
-- navegador que realizou a alteração.
CREATE TABLE IF NOT EXISTS review_history (
  id BIGSERIAL PRIMARY KEY,
  analysis_id UUID NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  before_state JSONB NOT NULL,
  after_state JSONB NOT NULL,
  undone BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS artifacts (
  id UUID PRIMARY KEY,
  analysis_id UUID NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (analysis_id, kind)
);

CREATE INDEX IF NOT EXISTS findings_analysis_page_idx ON findings(analysis_id, page_id);
CREATE INDEX IF NOT EXISTS findings_review_status_idx ON findings(analysis_id, review_status);
CREATE INDEX IF NOT EXISTS analysis_candidates_review_idx ON analysis_candidates(analysis_id, status);
CREATE INDEX IF NOT EXISTS review_history_analysis_idx ON review_history(analysis_id, id);

ALTER TABLE analyses ADD COLUMN IF NOT EXISTS active_item_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE analyses ADD COLUMN IF NOT EXISTS warnings JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE analyses ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'baseline-vector-cv';
ALTER TABLE analysis_pages ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '';
ALTER TABLE analysis_pages ADD COLUMN IF NOT EXISTS text TEXT NOT NULL DEFAULT '';
