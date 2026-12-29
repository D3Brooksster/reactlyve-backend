import type { Request, Response } from 'express';
import pool, { query } from '../config/database.config';
import { sealPasscode } from '../utils/messagePasscodes';
import {
  getMessageByShareableLink, verifyMessagePasscode, getMessageById, getReactionById,
  deleteMessageAndReaction, deleteAllReactionsForMessage, deleteReactionById
} from './messageController';

jest.mock('../config/database.config', () => ({
  __esModule: true, default: { query: jest.fn() }, query: jest.fn()
}));
jest.mock('../utils/cloudinaryUtils', () => ({ generateDownloadUrl: jest.fn() }));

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
  });
});

describe('sender dashboard', () => {
  it.each([getMessageById, getReactionById, deleteMessageAndReaction, deleteAllReactionsForMessage, deleteReactionById])(
    'only reads or deletes resources belonging to the signed-in sender', async handler => {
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
