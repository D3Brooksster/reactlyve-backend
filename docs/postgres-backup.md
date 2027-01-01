# PostgreSQL backup and recovery

**Prepared only.** No runner, export, alert, storage, role or recovery instance is created by this repository. Obtain explicit approval for providers, location, data processing, cost, network changes, each production export or a scoped recurring export schedule, and any restore or cutover. Do not run this job against production as a test.

## What can be recovered

- Keep [Render point-in-time recovery](https://render.com/docs/postgresql-backups) for recent incidents. The reported three days match paid Postgres on Hobby. Confirm the actual earliest/latest restore times on the database's Recovery page and record them in the restricted operations log. Free compute has no PITR. Render excludes the most recent ten minutes and creates another instance for a restore. Review the copied network allow list, capacity, cost and target time **before** approval.
- The [standalone job](../ops/postgres-backup/backup.cjs) adds one independent, client-encrypted logical snapshot each day at 03:17 UTC. A missed run can increase data loss beyond 24 hours. This is a full [custom-format dump](https://www.postgresql.org/docs/current/app-pgdump.html) of one database. It excludes cluster roles, infrastructure, application secrets and Cloudinary files. Keep separate recovery records for all of these. Measure restore time during rehearsals.
- Expect roughly 30–31 daily ciphertexts plus retries. Budget storage using measured compressed size, plus independent compute, requests, Render egress, monitoring, and isolated restore costs. This implementation fails above 4 GiB per encrypted object. Review capacity, disk space and run time before approaching that limit. Never fall back to plaintext.

## Approval and setup checklist

1. **Separation.** Use a dedicated Linux runner outside Render in an approved AWS account and region, a separate recovery administrator with MFA and an unprivileged `reactlyve-backup` service user. Protect the account independently of Render and the app. Use a patched Node 22 runtime, matching PostgreSQL client major, [age 1.4](https://github.com/FiloSottile/age) with native PQ recipients and AWS CLI v2 supporting conditional writes. Pin verified tool builds on the host. Keep the machine single purpose, restrict egress, disable core dumps and encrypt swap and temporary storage.
2. **Keys.** On a separate trusted recovery workstation run `age-keygen -o identity.txt` under `umask 077` in encrypted storage. Escrow the private identity and a separately secured recovery copy with named custodians. Verify recovery from both copies against synthetic data. Give the job only the checked public recipient beginning `age1pq1`. Store the recipient fingerprint, activation dates and key version in a restricted asset register. Preserve old identities until the last encrypted archive using each has expired and removal is verified. The application’s `MESSAGE_PASSCODE_ENCRYPTION_KEY` versions need their own escrow outside both database and bucket. Never put private keys in the repository, runner, logs or bucket.
3. **Destination.** Use a new private general-purpose S3 bucket with public access blocked, TLS required, bucket-owner enforcement and SSE-S3. Never enable versioning, replication or Object Lock on this bucket. Install the [single lifecycle rule](../ops/postgres-backup/lifecycle.json) on this dedicated bucket only. Applying lifecycle configuration replaces existing rules. Grant the instance role `s3:GetBucketVersioning` and `s3:GetLifecycleConfiguration` on this bucket plus `s3:PutObject` on `postgres/*` only. [Require conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html) in bucket policy. No runner read, listing, delete, policy or lifecycle write rights. Use separate monitored read access for recovery and audits. Protect administrative changes with independent review.
4. **Database.** Give the runner a dedicated read-only login for this database with access to every required schema, table, sequence and large object, including future objects. Check row security and schema changes during restore drills. Restrict [Render external access](https://render.com/docs/postgresql-creating-connecting) to approved addresses including this runner's fixed egress, preserving existing legitimate access. Use the full external DNS name, port 5432 and [verified TLS](https://www.postgresql.org/docs/current/libpq-ssl.html). Supply a mounted `.pgpass` file owned by the service user with mode 0600 and a trusted CA bundle. The runner never needs app credentials.
5. **Monitoring.** Set up a separate [Healthchecks.io cron check](https://healthchecks.io/docs/configuring_checks/) for `17 3 * * *` UTC with 60 minutes' grace and POST only. Route failure and recovery to the duty operator and backup contact independently of app email. The [ping API](https://healthchecks.io/docs/http_api/) receives only a secret identifier and outcome, no payload. A failure attempts `/fail` and exits nonzero. A stopped runner, missing credentials for the monitor or unreachable ping endpoint should trigger the missed-run alarm by 04:17 UTC. Independently monitor failed systemd units. Verify the check is armed with a first successful ping and test **both** explicit failure and missed-run delivery on an approved synthetic setup.
6. **Installation.** Install `backup.cjs` and `lifecycle.json` root-owned under `/opt/reactlyve-backup/`. Check the binary paths in the [service](../ops/postgres-backup/reactlyve-postgres-backup.service) and job. Install that unit and the [timer](../ops/postgres-backup/reactlyve-postgres-backup.timer) under `/etc/systemd/system/`. Supply `/etc/reactlyve-backup/job.env` as root-owned 0600 outside the project. No other app environment is read.

```dotenv
POSTGRES_BACKUP_ENABLED=no
PGHOST=external-host.invalid
PGDATABASE=synthetic
PGUSER=backup_reader
PGPASSFILE=/etc/reactlyve-backup/pgpass
PGSSLROOTCERT=/etc/ssl/certs/ca-certificates.crt
AWS_REGION=approved-region
BACKUP_OWNER=replace-with-12-digit-bucket-owner
BACKUP_BUCKET=replace-with-private-bucket
AGE_RECIPIENT=replace-with-public-recipient
HEALTHCHECKS_ID=replace-with-secret-check-uuid
```

7. **Commissioning.** The existing backend CI runs the offline tests. Locally use `npm test -- --runInBand --runTestsByPath ops/postgres-backup/backup.test.cjs`. These use synthetic streams and fake storage and monitoring. For an approved sandbox, set `POSTGRES_BACKUP_ENABLED=yes` with unique sandbox credentials. Reload units, validate the schedule, then start the service once. Verify [S3's returned checksum and expiry](https://docs.aws.amazon.com/cli/latest/reference/s3api/put-object.html), restore the result and exercise alerts. Only after the separate production approval repeat provisioning for production and enable the timer. Check the next trigger and first two runs. A persistent timer can run a missed job immediately. Offboarding requires disabling the timer and revoking access while retaining expiry and monitoring until the last object is gone.

## Retention and incidents

The job checks unversioned status and the exact 30-day rule before the dump. It streams `pg_dump` to `age`, stages only ciphertext, checks both tool exits, uploads to a unique key, verifies the returned SHA-256 checksum and expiry, removes local ciphertext, then reports success. The host's temporary directory must also be cleared after hard interruptions. [S3 rounds expiry up to midnight UTC](https://docs.aws.amazon.com/AmazonS3/latest/userguide/intro-lifecycle-rules.html) and [physical removal is asynchronous](https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-expire-general-considerations.html). This is a 30-day lifecycle rule, with no strict 720-hour purge guarantee. Resolve any stricter requirement before enabling. Audit oldest and newest objects, expiration headers and absence of retained versions daily with separate read access. Escalate overdue objects and confirm the first actual disposal after commissioning.

On failure, the duty operator checks the systemd failure stage and last verified archive, Render recovery window and remaining space. Inspect access, certificate, tool version, retention, role and connectivity changes without copying secret output. A failed confirmation can follow an actual write. Reconcile that object separately. Restore the safeguard before retrying within the approved scope, confirm the new heartbeat and document any gap. Escalate if an expected daily copy is absent, access is suspicious or deletion is overdue. Never disable the check to clear an incident.

## Isolated restore drill

Before launch, quarterly and after key, schema or tooling changes, time a synthetic end-to-end restore and record the result, including alert receipt, snapshot age, owner, time to recovery and unresolved exceptions. A checksum alone cannot demonstrate recoverability.

### Local rehearsal without providers

**Passed on 1 January 2027.** On Windows, PostgreSQL 17.12 and age 1.4.0 completed a real custom dump, encryption, decryption and transactional restore of synthetic records. Link states and the foreign key matched. Both the success heartbeat and forced retention failure reached the injected notification recorder. The cluster shut down and temporary data was removed. Production uses PostgreSQL 16. Repeat with matching PostgreSQL 16 tools on the proposed Linux runner before activation.

Run [the synthetic rehearsal](../ops/postgres-backup/rehearse.cjs) as a non-root user with trusted PostgreSQL server and client tools and age 1.4.0. Supply absolute paths to the binary directories. Use a private temporary directory on a machine with no production access.

```sh
node ops/postgres-backup/rehearse.cjs --synthetic /usr/lib/postgresql/17/bin /usr/local/bin
```

This creates a temporary cluster on a random loopback port with a disposable password and a separate age identity. It exercises the job's real custom-format dump, streaming encryption, ciphertext checksum, decryption and transactional restore, then compares two synthetic link states and their foreign key. The test injects storage responses and a local notification recorder. It checks a success heartbeat and an explicit failure for an invalid retention setup. No cloud CLI, provider requests, deployed credentials or existing database are used. Cleanup stops the cluster and removes the temporary test files. After a hard interruption check the temporary directory for a stopped or orphaned `reactlyve-drill-*` instance before retrying.

The local cluster uses loopback without TLS. A separate approved rehearsal must verify external TLS, least-privilege database access, the destination policy, restoration from the actual bucket, escrowed key retrieval, notification delivery and the missed-run alarm.

### Approved recovery environment

1. Choose a known-good timestamp before the incident. For recent recovery prefer PITR where available. For an archive, use the separate read role to retrieve the ciphertext into an isolated recovery environment. Verify SHA-256 against S3, the object date, expected recipient identity and origin. Decrypt only with escrowed credentials in the recovery environment. Protect against untrusted dump contents. Block all outbound traffic and app access, including cron jobs, mail, webhooks and media deletion.
2. For a trusted **synthetic** archive, use Bash in a disposable PostgreSQL instance with the matching major and extensions, an empty cluster socket at `/run/reactlyve-drill`, and no access to production. Use an encrypted temporary volume with restricted logging. The target must be newly created. The [restore](https://www.postgresql.org/docs/current/app-pgrestore.html) skips ownership and grants. Rebuild and verify these separately from reviewed configuration.

```bash
set -euo pipefail
umask 077
createdb --host=/run/reactlyve-drill --template=template0 reactlyve_drill
age --decrypt --identity /secure/identity.txt backup.dump.age |
  pg_restore --host=/run/reactlyve-drill --dbname=reactlyve_drill \
    --single-transaction --no-owner --no-privileges
```

3. Compare expected tables, counts, foreign keys, migrations and a known encrypted passcode fixture. Check first-take digests and redemption attribution, consent, suppression and deletion records, and references to original media. Reconcile post-snapshot consumed links, uploads, removals, opt-outs, sent notifications and revoked credentials **before** access. Keep uncertain links disabled and any pending sends or deletion jobs quarantined. Maintain a minimal restricted deletion and suppression record separately for this purpose. Prevent erased data from returning to use during the backup lifetime.
4. Record only non-sensitive results. Dispose of the isolated instance, recovery materials and temporary access after authorized use. For real recovery, require explicit sign-off on reconciliation, new connection configuration, rollback and cutover. Preserve the source database. No automatic failover or replay is part of this job.
