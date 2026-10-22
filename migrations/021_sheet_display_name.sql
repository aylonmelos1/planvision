-- Nome da prancha definido pelo usuário. O nome detectado continua em "name".
ALTER TABLE analysis_pages
  ADD COLUMN IF NOT EXISTS display_name TEXT;

ALTER TABLE analysis_pages
  DROP CONSTRAINT IF EXISTS analysis_pages_display_name_check;

ALTER TABLE analysis_pages
  ADD CONSTRAINT analysis_pages_display_name_check
  CHECK (display_name IS NULL OR char_length(display_name) BETWEEN 1 AND 120);
