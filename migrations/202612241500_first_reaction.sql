-- Existing messages keep their current sharing rules. An existing video
-- without a digest is still final and cannot be replaced.
DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_attribute WHERE attrelid = 'messages'::regclass
      AND attname = 'single_use_only' AND NOT attisdropped
  ) THEN
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS single_use_only boolean NOT NULL DEFAULT false;
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_attribute WHERE attrelid = 'reactions'::regclass
      AND attname = 'upload_sha256' AND NOT attisdropped
  ) THEN
    ALTER TABLE reactions ADD COLUMN IF NOT EXISTS upload_sha256 text;
  END IF;
END;
$migration$;
