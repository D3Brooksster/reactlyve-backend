-- Only new claims made under a test-recipient restriction are marked as tests.
ALTER TABLE email_deliveries ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
