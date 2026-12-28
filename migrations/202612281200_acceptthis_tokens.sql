-- One row per installation for the signup scope only. Times use the signed
-- UTC millisecond format. Expiry cleanup must preserve the replay watermark.
CREATE TABLE IF NOT EXISTS acceptthis_signup_tokens (
  site uuid PRIMARY KEY,
  last_stamp bigint NOT NULL DEFAULT 0,
  latest_expiry bigint NOT NULL,
  active bytea,
  active_expires bigint NOT NULL,
  previous bytea,
  previous_expires bigint,
  previous_until bigint,
  check_after bigint,
  candidate bytea,
  candidate_expires bigint,
  candidate_until bigint,
  candidate_id uuid
);

-- Keep the IDs even when a delivery failed or a prior credential was restored.
CREATE TABLE IF NOT EXISTS acceptthis_signup_rotations (
  site uuid NOT NULL,
  rotation uuid NOT NULL,
  PRIMARY KEY (site, rotation)
);
