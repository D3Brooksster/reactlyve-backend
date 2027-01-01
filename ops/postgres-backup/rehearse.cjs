'use strict';

// Run the real dump/encrypt pipeline against a fresh loopback-only cluster.
// No app environment, existing databases, cloud clients or external pings.
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { run } = require('./backup.cjs');
const policy = require('./lifecycle.json');

async function localPort() {
  const server = net.createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(String(port)));
    });
  });
}

async function rehearse(pgBin, ageBin) {
  if (![pgBin, ageBin].every(p => p && path.isAbsolute(p))) throw new Error('Invalid binary paths');
  const pg = name => path.join(pgBin, name);
  const age = name => path.join(ageBin, name);
  const port = await localPort();
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, 'reactlyve-drill-'));
  const cluster = path.join(dir, 'cluster');
  const password = randomBytes(32).toString('hex');
  const identity = path.join(dir, 'identity');
  const passfile = path.join(dir, 'pgpass');
  const init = path.join(dir, 'init');
  const base = {
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec } : {}),
    // Portable Windows distributions also resolve the Visual C++ runtime via PATH.
    PATH: [pgBin, ageBin, process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin'].join(path.delimiter),
    HOME: dir, TMP: dir, TEMP: dir, TMPDIR: dir, LC_ALL: 'C',
  };
  const db = {
    ...base, PGHOST: '127.0.0.1', PGPORT: port, PGUSER: 'drill', PGPASSFILE: passfile,
    PGDATABASE: 'postgres', PGSSLMODE: 'disable', PGCONNECT_TIMEOUT: '60',
  };
  const cmd = (tool, args, env = base, input) => execFileSync(tool, args, {
    env, input, windowsHide: true, timeout: 600000,
    // Don't let a detached postmaster hold the launcher's output pipes open.
    stdio: tool === pg('pg_ctl') ? 'ignore' : 'pipe',
  });
  const query = (sql, database = 'postgres') =>
    cmd(pg('psql'), ['-XwAt', '-v', 'ON_ERROR_STOP=1', '-c', sql], { ...db, PGDATABASE: database }).toString().trim();
  const events = [];
  let encrypted;
  let stage = 'initialising local cluster';
  try {
    fs.writeFileSync(init, password + '\n', { mode: 0o600 });
    fs.writeFileSync(passfile, '127.0.0.1:' + port + ':*:drill:' + password + '\n', { mode: 0o600 });
    cmd(pg('initdb'), ['-D', cluster, '-A', 'scram-sha-256', '-U', 'drill', '--pwfile', init,
      '--no-locale', '-E', 'UTF8', '--no-sync']);
    fs.appendFileSync(path.join(cluster, 'postgresql.conf'), [
      '', "listen_addresses = '127.0.0.1'", "unix_socket_directories = ''",
      'port = ' + port, 'max_connections = 10', 'shared_buffers = 8MB', '',
    ].join('\n'));
    stage = 'starting local cluster';
    cmd(pg('pg_ctl'), ['-D', cluster, '-l', path.join(dir, 'postgres.log'), '-w', 'start']);
    stage = 'creating synthetic records';
    query('CREATE DATABASE recovered TEMPLATE template0');
    query(`CREATE TABLE takes(id integer PRIMARY KEY, digest text UNIQUE);
      CREATE TABLE links(id integer PRIMARY KEY, redeemed integer REFERENCES takes(id));
      INSERT INTO takes VALUES(1, 'synthetic-clip');
      INSERT INTO links VALUES(1,1), (2,NULL);`);
    stage = 'generating a disposable age identity';
    cmd(age('age-keygen'), ['-o', identity]);
    const recipient = cmd(age('age-keygen'), ['-y', identity]).toString().trim();
    const config = {
      POSTGRES_BACKUP_ENABLED: 'yes', HEALTHCHECKS_ID: '00000000-0000-0000-0000-000000000000',
      BACKUP_OWNER: '000000000000', BACKUP_BUCKET: 'synthetic-drill', AWS_REGION: 'eu-west-2',
      AGE_RECIPIENT: recipient, PGHOST: 'test.invalid', PGDATABASE: 'postgres', PGUSER: 'drill',
      PGPASSFILE: '/unused', PGSSLROOTCERT: '/unused',
    };
    const adapters = {
      start(program, args, options) {
        assert(['pg_dump', 'age'].includes(program));
        const dump = program === 'pg_dump';
        return spawn(dump ? pg(program) : age(program), args, {
          ...options, windowsHide: true,
          env: dump ? { ...db, PGOPTIONS: options.env.PGOPTIONS } : base,
        });
      },
      exec(tool, args) {
        assert.equal(tool, 'aws');
        if (args[1] === 'get-bucket-versioning') return '[null]';
        if (args[1] === 'get-bucket-lifecycle-configuration') return JSON.stringify(policy);
        assert.equal(args[1], 'put-object');
        encrypted = fs.readFileSync(args[args.indexOf('--body') + 1]);
        return JSON.stringify({
          ChecksumSHA256: createHash('sha256').update(encrypted).digest('base64'),
          Expiration: 'expiry-date="' + new Date(Date.now() + 30.5 * 86400000).toUTCString() +
            '", rule-id="reactlyve-postgres-30d"',
        });
      },
      async request(url, options) {
        assert.equal(options.method, 'POST');
        assert.equal(options.body, undefined);
        events.push(url);
        return { status: 200, text: async () => 'OK' };
      },
    };
    stage = 'streaming pg_dump into age';
    await run(config, adapters);
    stage = 'restoring into the empty target';
    const plaintext = cmd(age('age'), ['--decrypt', '--identity', identity], base, encrypted);
    cmd(pg('pg_restore'), ['--dbname=recovered', '--single-transaction', '--no-owner', '--no-privileges'],
      db, plaintext);
    const verify = 'SELECT links.id, digest FROM links LEFT JOIN takes ON takes.id=links.redeemed ORDER BY links.id';
    assert.equal(query(verify, 'recovered').replaceAll('\r', ''), '1|synthetic-clip\n2|');
    assert.equal(query(verify, 'recovered'), query(verify));
    assert.equal(query("SELECT count(*) FROM pg_constraint WHERE conrelid='links'::regclass AND contype='f'", 'recovered'), '1');
    stage = 'verifying failure notification';
    await assert.rejects(run(config, { ...adapters, exec: () => '["Enabled"]' }), /retention preflight/);
    const ping = 'https://hc-ping.com/' + config.HEALTHCHECKS_ID;
    assert.deepEqual(events, [ping, ping + '/fail']);
    console.log('Synthetic restore, constraints, success heartbeat and failure alert passed.');
  } catch (error) {
    const code = error.code || error.status || 'verification';
    throw new Error('Synthetic drill failed during ' + stage + ' (' + code + ')');
  } finally {
    if (fs.existsSync(path.join(cluster, 'postmaster.pid'))) {
      cmd(pg('pg_ctl'), ['-D', cluster, '-m', 'fast', '-w', 'stop']);
    }
    assert.equal(path.dirname(fs.realpathSync(dir)), root);
    assert.match(path.basename(dir), /^reactlyve-drill-[a-zA-Z0-9]{6}$/);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 16 });
  }
}

if (require.main === module) {
  if (process.argv.length !== 5 || process.argv[2] !== '--synthetic') {
    console.error('Usage: node rehearse.cjs --synthetic ABSOLUTE_POSTGRES_BIN_DIR ABSOLUTE_AGE_BIN_DIR');
    process.exitCode = 2;
  } else {
    rehearse(process.argv[3], process.argv[4]).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
