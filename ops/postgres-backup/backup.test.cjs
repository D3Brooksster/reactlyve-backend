'use strict';

const { run } = require('./backup.cjs');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const policy = require('./lifecycle.json');

// Exercise the real byte pipelines with synthetic children, disk and hashes.
// No external binaries, network or account.
function tool({ data, code = 0, warning }) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  let closed = false;
  child.kill = () => {
    if (closed) return;
    closed = true;
    child.stdout.end();
    child.stderr.end();
    child.emit('close', 1);
  };
  process.nextTick(() => {
    if (closed) return;
    child.stdin.resume();
    child.stdout.end(Buffer.from(data));
    child.stderr.end(warning);
    closed = true;
    child.emit('close', code);
  });
  return child;
}

function fixture({ dump, encrypt, versioning, rules, result, heartbeat } = {}) {
  const env = {
    POSTGRES_BACKUP_ENABLED: 'yes',
    HEALTHCHECKS_ID: '00000000-0000-0000-0000-000000000000',
    AGE_RECIPIENT: 'age1pq1' + 'q'.repeat(1950),
    PGHOST: 'db.invalid', PGDATABASE: 'synthetic', PGUSER: 'backup',
    PGPASSFILE: '/run/secrets/pgpass', PGSSLROOTCERT: '/ca.pem',
    BACKUP_BUCKET: 'test-only', BACKUP_OWNER: '012345678901', AWS_REGION: 'eu-west-2',
    DATABASE_URL: 'never forward', PGSSLMODE: 'disable',
  };
  const request = jest.fn(async url => ({
    status: url.endsWith('/fail') ? 200 : heartbeat ?? 200,
    text: async () => 'OK',
  }));
  const start = jest.fn(program => program === 'pg_dump'
    ? tool({ data: 'PGDMP-synthetic-sensitive', ...dump })
    : tool({ data: 'age-encryption.org/v1\n' + 'x'.repeat(400), ...encrypt }));
  const uploaded = [];
  const exec = jest.fn((_, args) => {
    switch (args[1]) {
      case 'get-bucket-versioning': return JSON.stringify([versioning ?? null]);
      case 'get-bucket-lifecycle-configuration': return JSON.stringify({ Rules: rules ?? policy.Rules });
      case 'put-object': {
        const file = args[args.indexOf('--body') + 1];
        const data = fs.readFileSync(file);
        const expires = new Date(Date.now() + 30.5 * 86400000).toUTCString();
        uploaded.push({ args, file, data });
        return JSON.stringify({
          ChecksumSHA256: createHash('sha256').update(data).digest('base64'),
          Expiration: 'expiry-date="' + expires + '", rule-id="reactlyve-postgres-30d"',
          ...result,
        });
      }
      default: throw new Error('Unexpected storage command');
    }
  });
  return { env, start, exec, request, uploaded };
}

test('checks encryption, cleanup, write protections, checksum, isolated environments and heartbeat', async () => {
  const f = fixture();
  const key = await run(f.env, f);
  expect(key).toMatch(/^postgres\/.+\.dump\.age$/);
  expect(f.uploaded).toHaveLength(1);
  const { data, args, file } = f.uploaded[0];
  expect(data.toString()).not.toContain('sensitive');
  expect(fs.existsSync(path.dirname(file))).toBe(false);
  expect(args[args.indexOf('--key') + 1]).toBe(key);
  expect(args[args.indexOf('--if-none-match') + 1]).toBe('*');
  expect(args[args.indexOf('--checksum-sha256') + 1]).toBe(createHash('sha256').update(data).digest('base64'));
  const [pg, age] = f.start.mock.calls;
  expect(pg[2].env).toMatchObject({ PGSSLMODE: 'verify-full', PGPASSFILE: f.env.PGPASSFILE });
  expect(pg[2].env).not.toHaveProperty('DATABASE_URL');
  expect(age[1]).toEqual(['--encrypt', '--recipient', f.env.AGE_RECIPIENT]);
  expect(age[2].env).not.toHaveProperty('PGPASSFILE');
  for (const [, cmd, { env }] of f.exec.mock.calls) {
    expect(cmd[cmd.indexOf('--expected-bucket-owner') + 1]).toBe(f.env.BACKUP_OWNER);
    expect(env).not.toHaveProperty('PGPASSFILE');
    expect(env).not.toHaveProperty('HEALTHCHECKS_ID');
  }
  expect(f.request.mock.calls.map(([url]) => url)).toEqual(['https://hc-ping.com/' + f.env.HEALTHCHECKS_ID]);
  expect(f.request.mock.calls[0][1]).not.toHaveProperty('body');
});

test.each(['POSTGRES_BACKUP_ENABLED', 'HEALTHCHECKS_ID'])('missing %s means no external calls', async field => {
  const f = fixture();
  delete f.env[field];
  await expect(run(f.env, f)).rejects.toThrow('configuration');
  expect(f.start).not.toHaveBeenCalled();
  expect(f.exec).not.toHaveBeenCalled();
  expect(f.request).not.toHaveBeenCalled();
});

test.each([
  ['database credentials', { PGDATABASE: 'host=wrong sslmode=disable' }, {}],
  ['private age identity', { AGE_RECIPIENT: 'AGE-SECRET-KEY-EXAMPLE' }, {}],
  ['enabled versioning', {}, { versioning: 'Enabled' }],
  ['suspended versioning', {}, { versioning: 'Suspended' }],
  ['no lifecycle', {}, { rules: [] }],
  ['wrong duration', {}, { rules: [{ ...policy.Rules[0], Expiration: { Days: 31 } }] }],
])('refuses %s before opening the database', async (_, config, options) => {
  const f = fixture(options);
  await expect(run({ ...f.env, ...config }, f)).rejects.toThrow();
  expect(f.start).not.toHaveBeenCalled();
  expect(f.request.mock.calls[0][0]).toMatch(/\/fail$/);
});

test.each([
  ['partial dump', { dump: { code: 1 } }],
  ['empty dump', { dump: { data: '' } }],
  ['unexpected archive', { dump: { data: 'sql text' } }],
  ['database warning', { dump: { warning: 'sensitive' } }],
  ['encryption failure', { encrypt: { code: 1 } }],
  ['plaintext passthrough', { encrypt: { data: 'PGDMP-example' } }],
])('never uploads after %s', async (_, options) => {
  const f = fixture(options);
  await expect(run(f.env, f)).rejects.toThrow('dump and encryption');
  expect(f.uploaded).toHaveLength(0);
  expect(f.request.mock.calls.map(([url]) => url)).toEqual(['https://hc-ping.com/' + f.env.HEALTHCHECKS_ID + '/fail']);
});

test.each([
  ['checksum', { ChecksumSHA256: 'wrong' }],
  ['absent expiry', { Expiration: undefined }],
  ['bad expiry date', { Expiration: 'expiry-date="1 Jan 2000", rule-id="reactlyve-postgres-30d"' }],
])('flags bad %s even after successful write and removes local ciphertext', async (_, result) => {
  const f = fixture({ result });
  await expect(run(f.env, f)).rejects.toThrow('upload and verification');
  expect(fs.existsSync(path.dirname(f.uploaded[0].file))).toBe(false);
  expect(f.request.mock.calls[0][0]).toMatch(/\/fail$/);
});

test('unavailable success monitor fails the job', async () => {
  const f = fixture({ heartbeat: 500 });
  await expect(run(f.env, f)).rejects.toThrow('heartbeat');
  expect(f.request.mock.calls[1][0]).toMatch(/\/fail$/);
});
