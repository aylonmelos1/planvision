ALTER TABLE catalog_items
  ADD COLUMN IF NOT EXISTS visual_profile JSONB;

ALTER TABLE symbol_library_versions
  ADD COLUMN IF NOT EXISTS visual_profile JSONB;
