-- Existing viewed links have no reliable attribution. Leave them expired.
-- Avoid taking an exclusive table lock on every subsequent server start.
DO $migration$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = 'message_links'::regclass
          AND attname = 'redeemed_reaction_id' AND NOT attisdropped
    ) THEN
        ALTER TABLE message_links
            ADD COLUMN IF NOT EXISTS redeemed_reaction_id UUID REFERENCES reactions(id) ON DELETE SET NULL;
        CREATE INDEX IF NOT EXISTS idx_message_links_redeemed_reaction_id
            ON message_links (redeemed_reaction_id) WHERE redeemed_reaction_id IS NOT NULL;
    END IF;
END;
$migration$;
