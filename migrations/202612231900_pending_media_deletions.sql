-- Rows become visible to the cleanup worker only after their transaction commits.
CREATE TABLE IF NOT EXISTS pending_media_deletions (
  url TEXT PRIMARY KEY,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS pending_media_deletions_available_at
  ON pending_media_deletions(available_at);
