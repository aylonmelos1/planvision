ALTER TABLE catalog_items
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS visual_description TEXT,
  ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'it4',
  ADD COLUMN IF NOT EXISTS item_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS reference_image_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS symbol_library_images (
  id UUID PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES catalog_items(id),
  filename TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('image/png','image/jpeg','image/webp')),
  caption TEXT NOT NULL DEFAULT '',
  sha256 TEXT NOT NULL,
  image_data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS symbol_library_versions (
  item_id TEXT NOT NULL REFERENCES catalog_items(id),
  version INTEGER NOT NULL CHECK (version > 0),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  visual_description TEXT,
  category TEXT NOT NULL,
  unit TEXT NOT NULL,
  measurement_type TEXT NOT NULL,
  aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
  reference_page INTEGER,
  reference_image_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  change_note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, version)
);

CREATE TABLE IF NOT EXISTS symbol_library_catalog_releases (
  version TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  items JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS symbol_library_state (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton=TRUE),
  current_version TEXT NOT NULL REFERENCES symbol_library_catalog_releases(version),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS symbol_library_images_item_idx ON symbol_library_images(item_id, created_at);
CREATE INDEX IF NOT EXISTS symbol_library_versions_item_idx ON symbol_library_versions(item_id, version DESC);
CREATE INDEX IF NOT EXISTS symbol_library_releases_created_idx ON symbol_library_catalog_releases(created_at DESC);
