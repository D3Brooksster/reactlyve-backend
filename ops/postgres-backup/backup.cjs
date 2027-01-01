'use strict';

// Standalone Linux job. No app imports, default database, dotenv or scheduler.
const { spawn, execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { isDeepStrictEqual } = require('node:util');
const lifecycle = require('./lifecycle.json');

const PATH = '/usr/local/bin:/usr/bin:/bin';
const DAY = 86400000;

function check(condition) {
  if (!condition) throw new Error('Invalid backup state');
}

function database(env) {
  const { PGHOST, PGDATABASE, PGUSER, PGPASSFILE, PGSSLROOTCERT } = env;
  check(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(PGHOST || ''));
  check([PGDATABASE, PGUSER].every(value => /^[\w-]+$/.test(value || '')));
  check([PGPASSFILE, PGSSLROOTCERT].every(value => path.posix.isAbsolute(value)));
  return {
    PATH, PGHOST, PGDATABASE, PGUSER, PGPASSFILE, PGSSLROOTCERT,
    PGPORT: '5432', PGCONNECT_TIMEOUT: '15', PGSSLMODE: 'verify-full',
    PGGSSENCMODE: 'disable', PGOPTIONS: '-c default_transaction_read_only=on',
  };
}

// Only use the dedicated host's instance role. Keep the database credentials
// and ping token out of AWS, and never log subprocess output or arguments.
function s3(env, exec, operation, args = []) {
  const result = exec('aws', [
    's3api', operation, '--bucket', env.BACKUP_BUCKET,
    '--expected-bucket-owner', env.BACKUP_OWNER, '--output', 'json',
    '--no-cli-pager', ...args,
  ], {
    env: { PATH, AWS_REGION: env.AWS_REGION, AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true' },
    encoding: 'utf8', timeout: 600000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(result);
}

function succeeded(child) {
  return new Promise((resolve, reject) => {
    let warning = false;
    child.stderr.on('data', () => { warning = true; });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0 && !warning) resolve();
      else reject(new Error('Tool failed or emitted a warning'));
    });
  });
}

async function* validateHeader(stream, header) {
  const magic = Buffer.from(header);
  let offset = 0;
  for await (const bytes of stream) {
    if (offset < magic.length) {
      const end = Math.min(offset + bytes.length, magic.length);
      check(bytes.subarray(0, end - offset).equals(magic.subarray(offset, end)));
      offset = end;
    }
    yield bytes;
  }
  check(offset === magic.length);
}

async function encryptDump(pg, recipient, file, start) {
  const dump = start('pg_dump', ['--format=custom', '--no-password', '--lock-wait-timeout=30s'],
    { env: pg, timeout: 1800000, stdio: ['ignore', 'pipe', 'pipe'] });
  const age = start('age', ['--encrypt', '--recipient', recipient],
    { env: { PATH }, timeout: 1800000 });
  const tasks = [
    succeeded(dump), succeeded(age),
    pipeline(validateHeader(dump.stdout, 'PGDMP'), age.stdin),
    pipeline(validateHeader(age.stdout, 'age-encryption.org/v1\n'),
      fs.createWriteStream(file, { mode: 0o600, flags: 'wx' })),
  ];
  try {
    await Promise.all(tasks);
  } catch (err) {
    dump.kill();
    age.kill();
    await Promise.allSettled(tasks);
    throw err;
  }
}

async function ping(request, url) {
  const response = await request(url, {
    method: 'POST', signal: AbortSignal.timeout(10000), redirect: 'error',
  });
  check(response.status === 200 && (await response.text()).trim() === 'OK');
}

async function run(env, { start = spawn, exec = execFileSync, request = fetch } = {}) {
  let stage = 'configuration';
  let monitor;
  try {
    check(env.POSTGRES_BACKUP_ENABLED === 'yes');
    check(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(env.HEALTHCHECKS_ID || ''));
    monitor = 'https://hc-ping.com/' + env.HEALTHCHECKS_ID;
    const pg = database(env);
    // Native age 1.4 public recipient. age checks the encoding and checksum.
    check(/^age1pq1[a-z0-9]{1000,4096}$/.test(env.AGE_RECIPIENT || ''));
    check(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(env.BACKUP_BUCKET || ''));
    check(/^\d{12}$/.test(env.BACKUP_OWNER || '') && /^[a-z][a-z0-9-]+$/.test(env.AWS_REGION || ''));

    stage = 'retention preflight';
    const versioning = s3(env, exec, 'get-bucket-versioning', ['--query', '[Status]']);
    check(Array.isArray(versioning) && versioning.length === 1 && versioning[0] === null);
    const policy = s3(env, exec, 'get-bucket-lifecycle-configuration');
    check(isDeepStrictEqual(policy.Rules, lifecycle.Rules));

    stage = 'dump and encryption';
    const directory = fs.mkdtempSync(path.join(tmpdir(), 'reactlyve-postgres-'));
    const file = path.join(directory, 'backup.dump.age');
    const key = 'postgres/' + new Date().toISOString() + '-' + randomUUID() + '.dump.age';
    try {
      await encryptDump(pg, env.AGE_RECIPIENT, file, start);
      const size = fs.statSync(file).size;
      check(size > 256 && size <= 4 * 1024 ** 3);
      const hash = createHash('sha256');
      for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
      const checksum = hash.digest('base64');

      stage = 'upload and verification';
      const before = Date.now();
      const result = s3(env, exec, 'put-object', [
        '--key', key, '--body', file, '--if-none-match', '*',
        '--checksum-sha256', checksum, '--server-side-encryption', 'AES256',
      ]);
      check(result.ChecksumSHA256 === checksum && !result.VersionId);
      check(result.Expiration?.includes('rule-id="reactlyve-postgres-30d"'));
      const expires = Date.parse(result.Expiration.match(/expiry-date="([^"]+)"/)?.[1]);
      check(expires >= before + 30 * DAY && expires <= Date.now() + 31 * DAY);
      stage = 'cleanup';
    } finally {
      fs.rmSync(file, { force: true });
      fs.rmdirSync(directory);
    }
    stage = 'heartbeat';
    await ping(request, monitor);
    return key;
  } catch {
    if (monitor) {
      try { await ping(request, monitor + '/fail'); } catch { /* Missed-run alarm remains armed. */ }
    }
    throw new Error('Postgres backup failed during ' + stage);
  }
}

module.exports = { run };
if (require.main === module) {
  if (process.argv.length !== 3 || process.argv[2] !== '--run') {
    console.error('Disabled by default. See docs/postgres-backup.md.');
    process.exitCode = 2;
  } else {
    run(process.env).then(
      key => console.info('Verified encrypted backup', key),
      error => { console.error(error.message); process.exitCode = 1; },
    );
  }
}
