-- A separate flag distinguishes legacy codes (including arbitrary prefixes)
-- from authenticated ciphertext during the rolling upgrade.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS passcode_encrypted BOOLEAN NOT NULL DEFAULT FALSE;
