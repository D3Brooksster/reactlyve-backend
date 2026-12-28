-- Only needed for the short life of a pending attempt. Pre-upgrade attempts
-- have no verification evidence and must take the email confirmation path.
ALTER TABLE pending_signups
  ADD COLUMN IF NOT EXISTS google_email_evidence jsonb,
  ADD COLUMN IF NOT EXISTS marketing_form jsonb;
