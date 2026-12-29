-- Shared across both passcode checks and all running API instances. Only a
-- keyed digest of the client address and a message reference are retained.
CREATE TABLE IF NOT EXISTS passcode_attempts (
    subject text PRIMARY KEY,
    failures smallint NOT NULL,
    retry_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS passcode_attempts_expiry ON passcode_attempts (expires_at);

-- Return seconds before another check is allowed. A valid code does not
-- erase previous failures, and requests during a delay never extend it.
CREATE OR REPLACE FUNCTION passcode_attempt_delay(client_key text, message_key text, failed boolean)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
    checked_at timestamptz;
    wait_seconds integer;
    bucket text;
    threshold integer;
    attempts integer;
    delay integer;
BEGIN
    -- Lock even missing buckets. Always acquire client then message, using
    -- separate namespaces. Read the committed counts *after* waiting.
    PERFORM pg_advisory_xact_lock(hashtext('passcode-client'), hashtext(client_key));
    PERFORM pg_advisory_xact_lock(hashtext('passcode-message'), hashtext(message_key));
    checked_at := clock_timestamp();
    SELECT GREATEST(0, CEIL(EXTRACT(EPOCH FROM MAX(retry_at) - checked_at)))::integer
      INTO wait_seconds FROM passcode_attempts
      WHERE subject IN (client_key, message_key) AND expires_at > checked_at;
    IF wait_seconds > 0 OR NOT failed THEN RETURN wait_seconds; END IF;

    FOR bucket, threshold IN VALUES (client_key, 5), (message_key, 10) LOOP
        SELECT failures INTO attempts FROM passcode_attempts
          WHERE subject = bucket AND expires_at > checked_at;
        attempts := LEAST(COALESCE(attempts, 0) + 1, threshold + 5);
        delay := CASE WHEN attempts < threshold THEN 0
                      ELSE LEAST(300, 15 << (attempts - threshold)) END;
        INSERT INTO passcode_attempts (subject, failures, retry_at, expires_at)
          VALUES (bucket, attempts, checked_at + delay * interval '1 second', checked_at + interval '15 minutes')
          ON CONFLICT (subject) DO UPDATE SET failures = EXCLUDED.failures,
              retry_at = EXCLUDED.retry_at, expires_at = EXCLUDED.expires_at;
        wait_seconds := GREATEST(wait_seconds, delay);
    END LOOP;
    RETURN wait_seconds;
END;
$$;
