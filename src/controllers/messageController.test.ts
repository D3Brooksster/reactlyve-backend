import type { Request, Response } from 'express';
import pool, { query } from '../config/database.config';
import { sealPasscode } from '../utils/messagePasscodes';
import { deleteFromCloudinary } from '../utils/cloudinaryUtils';
import {
  getMessageByShareableLink, verifyMessagePasscode, getMessageById, getReactionById,
  deleteMessageAndReaction, deleteAllReactionsForMessage, deleteReactionById
} from './messageController';

jest.mock('../config/database.config', () => ({
  __esModule: true, default: { query: jest.fn(), connect: jest.fn() }, query: jest.fn()
}));
jest.mock('../utils/cloudinaryUtils', () => ({ generateDownloadUrl: jest.fn(), deleteFromCloudinary: jest.fn() }));

const read = query as jest.Mock;
const id = '00000000-1111-4444-8888-000000000000';
const req = {
  params: { id, linkId: id, messageId: id, reactionId: id },
  user: { id: 'sender' }, body: { passcode: 'pin' }
} as unknown as Request;
const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response);
const message = {
  id, senderid: 'sender', content: 'hello', mediatype: null, reaction_length: 10, createdat: new Date(),
  onetime: true, single_use_only: true, viewed: false, shareablelink: 'private'
};

beforeEach(() => {
  read.mockReset();
  process.env.JWT_SECRET = 'test-only';
  process.env.MESSAGE_PASSCODE_ENCRYPTION_KEY = Buffer.alloc(32, 2).toString('base64');
  (pool.query as jest.Mock).mockResolvedValue({ rows: [{ delay: 0 }] });
});

describe('recipient invitation', () => {
  it('leaves a one-time link untouched on repeated page loads and link previews', async () => {
    read.mockResolvedValue({ rows: [message] });
    const res = response();
    await getMessageByShareableLink(req, res);
    await getMessageByShareableLink(req, res);
    expect(res.json).toHaveBeenCalledTimes(2);
    expect(res.json).toHaveBeenLastCalledWith(expect.objectContaining({ onetime: true, linkViewed: false }));
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls.every(([sql]) => sql.trimStart().startsWith('SELECT'))).toBe(true);
  });

  it.each([getMessageByShareableLink, verifyMessagePasscode])('returns no content once used', async handler => {
    read.mockResolvedValueOnce({ rows: [{ ...message, passcode: 'pin', viewed: true }] });
    const res = response();
    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(410);
    expect(res.json).toHaveBeenCalledWith({ error: 'Link expired' });
  });

  it.each([false, true])('keeps the surprise private until verified (encrypted %s)', async encrypted => {
    read.mockResolvedValue({ rows: [{ ...message, passcode_encrypted: encrypted,
      passcode: encrypted ? sealPasscode(id, 'pin') : 'pin' }] });
    const res = response();
    await getMessageByShareableLink(req, res);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ hasPasscode: true }));
    expect((res.json as jest.Mock).mock.calls[0][0]).not.toHaveProperty('content');
    await verifyMessagePasscode(req, res);
    const result = (res.json as jest.Mock).mock.calls[1][0].message;
    expect(result).toMatchObject({ content: 'hello', mediaType: null, reaction_length: 10 });
    for (const key of ['passcode', 'passcode_encrypted', 'shareablelink', 'reactions', 'senderid']) expect(result).not.toHaveProperty(key);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls.every(([sql]) => sql.trimStart().startsWith('SELECT'))).toBe(true);
    expect(result.linkViewed).toBe(false);
  });
});

describe('sender dashboard', () => {
  it.each([getMessageById, getReactionById])(
    'only reads resources belonging to the signed-in sender', async handler => {
      read.mockResolvedValue({ rows: [] });
      const res = response();
      await handler(req, res);
      expect(res.status).toHaveBeenCalledWith(404);
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(expect.stringContaining('senderid = $2'), [id, 'sender']);
    }
  );

  it('shows starts, pending moderation, received replies and completed recordings separately', async () => {
    const now = new Date();
    read.mockResolvedValueOnce({ rows: [{ ...message, updatedat: now, passcode: sealPasscode(id, 'pin'), passcode_encrypted: true }] })
      .mockResolvedValueOnce({ rows: [
        {}, { videourl: 'clip', moderation_status: 'pending' }, { videourl: 'clip', moderation_status: 'approved' },
        { videourl: 'clip', moderation_status: 'rejected' }, {}
      ].map((row, i) => ({ ...row, id: String(i), createdat: now, updatedat: now })) })
      .mockImplementation(async (_sql: string, [key]: string[]) => ({
        rows: key === '4' ? [{ text: 'Thanks', createdat: now }] : []
      }));
    const res = response();
    await getMessageById(req, res);
    expect(res.status).toHaveBeenCalledWith(200);
    const result = (res.json as jest.Mock).mock.calls[0][0];
    expect(result.shareablelink).toBeNull();
    expect(result.passcode).toBe('pin');
    expect(result).not.toHaveProperty('passcode_encrypted');
    expect(result.reactions.map((r: {deliveryStatus: string}) => r.deliveryStatus))
      .toEqual(['opened', 'processing', 'ready', 'unavailable', 'received']);
    expect(read.mock.calls.every(([sql]) => sql.trimStart().startsWith('SELECT'))).toBe(true);
  });
});

describe('sender media deletion', () => {
  const handlers = [deleteReactionById, deleteAllReactionsForMessage, deleteMessageAndReaction];
  const media = (name: string) => 'https://res.cloudinary.com/test/video/upload/v3/' + name + '.mp4';
  const reaction = '00000000-1111-4444-8888-000000000001';
  const tx = jest.fn();
  const release = jest.fn();
  const rows = (...items: object[]) => ({ rows: items, rowCount: items.length });

  beforeEach(() => {
    tx.mockReset();
    release.mockClear();
    (pool.connect as jest.Mock).mockReset().mockResolvedValue({ query: tx, release });
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
    expect(read).not.toHaveBeenCalled();
    expect(deleteFromCloudinary).not.toHaveBeenCalled();
  });

  function setup(fail = '', empty = false) {
    tx.mockImplementation(async (sql: string) => {
      if (fail && sql.includes(fail)) throw new Error('synthetic failure');
      if (sql.includes('FROM messages') && sql.includes('FOR UPDATE')) return rows({ id });
      if (sql.includes('SELECT id FROM reactions')) return empty ? rows() : rows({ id: reaction }, { id });
      if (sql.includes('DELETE FROM replies')) return rows({ mediaurl: media('reply') }, { mediaurl: null });
      if (sql.includes('DELETE FROM reactions')) return rows(
        { videourl: media('video'), original_videourl: media('original') },
        { videourl: null, original_videourl: media('pending') }
      );
      if (sql.includes('DELETE FROM messages')) return rows({ imageurl: media('attachment'), original_imageurl: media('source') });
      return rows();
    });
  }

  it.each(handlers)('locks only resources belonging to the signed-in sender before deletion (%#)', async handler => {
    tx.mockResolvedValue(rows());
    const res = response();
    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(tx).toHaveBeenNthCalledWith(2, expect.stringContaining('senderid = $2'), [id, 'sender']);
    expect(tx.mock.calls[1][0]).toContain('FOR UPDATE');
    expect(tx.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN', expect.stringContaining('SELECT'), 'COMMIT']);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('queues just the selected recording and replies, deduplicating identical original URLs', async () => {
    tx.mockResolvedValue(rows())
      .mockResolvedValueOnce(rows())
      .mockResolvedValueOnce(rows({ id }))
      .mockResolvedValueOnce(rows({ id: reaction }))
      .mockResolvedValueOnce(rows({ mediaurl: media('reply') }))
      .mockResolvedValueOnce(rows({ videourl: media('video'), original_videourl: media('video') }));
    const res = response();
    await deleteReactionById({ ...req, params: { reactionId: reaction } } as unknown as Request, res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('WHERE r.id = $1 AND m.senderid = $2'), [reaction, 'sender']);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('AND ($2::uuid IS NULL OR id = $2)'), [id, reaction]);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('RETURNING mediaurl'), [[reaction]]);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('RETURNING videourl, original_videourl'), [id, [reaction]]);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO pending_media_deletions'), [[media('reply'), media('video')]]);
    expect(tx.mock.calls.some(([sql]) => sql.includes('DELETE FROM messages'))).toBe(false);
    expect(tx).toHaveBeenLastCalledWith('COMMIT');
  });

  it.each([deleteAllReactionsForMessage, deleteMessageAndReaction])('queues originals, pending videos and replies atomically (%#)', async handler => {
    setup();
    const res = response();
    await handler(req, res);
    const expected = ['reply', 'video', 'original', 'pending'];
    if (handler === deleteMessageAndReaction) expected.push('attachment', 'source');
    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('SELECT id FROM reactions'), [id, null]);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO pending_media_deletions'), [expected.map(media)]);
    expect(tx).toHaveBeenLastCalledWith('COMMIT');
  });

  it('keeps the message when deleting an empty set of reactions', async () => {
    setup('', true);
    const res = response();
    await deleteAllReactionsForMessage(req, res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx.mock.calls.some(([sql]) => /DELETE|INSERT/.test(sql))).toBe(false);
  });

  it('removes the attachment of a message with no reactions', async () => {
    setup('', true);
    const res = response();
    await deleteMessageAndReaction(req, res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('RETURNING imageurl, original_imageurl'), [id, 'sender']);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO pending_media_deletions'), [[media('attachment'), media('source')]]);
  });

  it.each(['DELETE FROM reactions', 'DELETE FROM messages', 'INSERT INTO pending_media_deletions', 'COMMIT'])(
    'rolls back the deletion if %s fails', async stage => {
      setup(stage);
      const res = response();
      await deleteMessageAndReaction(req, res);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
      expect(release).toHaveBeenCalledTimes(1);
    }
  );
});
