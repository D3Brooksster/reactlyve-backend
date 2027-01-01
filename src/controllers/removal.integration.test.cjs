/** @jest-environment ./scripts/postgres-test-environment.cjs */
// Exercise the actual PostgreSQL statements and constraints using disposable
// records. The application pool and the external media provider are never used.
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
jest.mock('../config/database.config', () => ({
  __esModule: true, default: { connect: jest.fn() }, query: jest.fn()
}));
jest.mock('../utils/cloudinaryUtils', () => ({}));
const pool = require('../config/database.config').default;
const { deleteReactionById, deleteMessageAndReaction } = require('./messageController');

it('preserves redemption and unrelated originals, and rolls back if the cleanup queue is unavailable', async () => {
  const db = new PGlite();
  const sender = randomUUID(), message = randomUUID(), first = randomUUID(), other = randomUUID();
  const url = name => 'https://res.cloudinary.com/synthetic/video/upload/v1/' + name + '.mp4';
  pool.connect.mockResolvedValue({
    release() {},
    async query(statement, params) {
      const { rows, affectedRows } = await db.query(statement, params);
      return { rows, rowCount: affectedRows };
    },
  });
  const req = { user: { id: sender }, params: { id: message, reactionId: first } };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await db.exec(`
      CREATE TABLE messages (id uuid PRIMARY KEY, senderid uuid, imageurl text, original_imageurl text);
      CREATE TABLE reactions (id uuid PRIMARY KEY, messageid uuid REFERENCES messages(id),
        videourl text, original_videourl text);
      CREATE TABLE replies (reactionid uuid REFERENCES reactions(id), mediaurl text);
      CREATE TABLE message_links (viewed boolean, redeemed_reaction_id uuid
        REFERENCES reactions(id) ON DELETE SET NULL);
    `);
    await db.query('INSERT INTO messages VALUES ($1,$2,NULL,$3)', [message, sender, url('attachment')]);
    await db.query('INSERT INTO reactions VALUES ($1,$2,$3,$3),($4,$2,NULL,$5)',
      [first, message, url('take'), other, url('pending')]);
    await db.query('INSERT INTO replies VALUES ($1,$2)', [first, url('reply')]);
    await db.query('INSERT INTO message_links VALUES (true,$1)', [first]);

    await deleteReactionById(req, res);
    expect(res.status).toHaveBeenLastCalledWith(500);
    expect((await db.query('SELECT * FROM replies')).rows).toHaveLength(1);
    expect((await db.query('SELECT * FROM reactions')).rows).toHaveLength(2);

    await db.exec(readFileSync(join(__dirname, '../../migrations/202612231900_pending_media_deletions.sql'), 'utf8'));
    await deleteReactionById(req, res);
    expect(res.status).toHaveBeenLastCalledWith(200);
    expect((await db.query('SELECT id FROM reactions')).rows).toEqual([{ id: other }]);
    expect((await db.query('SELECT * FROM message_links')).rows)
      .toEqual([{ viewed: true, redeemed_reaction_id: null }]);
    const queued = async () => (await db.query('SELECT url FROM pending_media_deletions ORDER BY url')).rows.map(r => r.url);
    expect(await queued()).toEqual(['reply', 'take'].map(url));

    await deleteMessageAndReaction(req, res);
    expect(res.status).toHaveBeenLastCalledWith(200);
    expect(await queued()).toEqual(['attachment', 'pending', 'reply', 'take'].map(url));
    expect((await db.query('SELECT * FROM messages')).rows).toHaveLength(0);
  } finally {
    errors.mockRestore();
    await db.close();
  }
}, 120000);
