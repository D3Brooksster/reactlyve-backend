import type { Request, Response } from 'express';
import pool, { query } from '../config/database.config';
import { deleteFromCloudinary, uploadVideoToCloudinary } from '../utils/cloudinaryUtils';
import {
  deleteMessageLink, getMessageByShareableLink, verifyMessagePasscode,
  initReaction, recordMediaReply
} from './messageController';

jest.mock('../config/database.config', () => ({
  __esModule: true, default: { connect: jest.fn(), query: jest.fn() }, query: jest.fn()
}));
jest.mock('../utils/cloudinaryUtils', () => ({
  deleteFromCloudinary: jest.fn(), uploadVideoToCloudinary: jest.fn()
}));
jest.mock('dotenv/config', () => ({}));

const read = query as jest.Mock;
const tx = jest.fn();
const release = jest.fn();
const upload = uploadVideoToCloudinary as jest.Mock;
const remove = deleteFromCloudinary as jest.Mock;
const rows = (...items: object[]) => ({ rows: items, rowCount: items.length });
const written = { rows: [], rowCount: 1 };
const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response);

beforeEach(() => {
  jest.resetAllMocks();
  (pool.connect as jest.Mock).mockResolvedValue({ query: tx, release });
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => { jest.restoreAllMocks(); });

describe('share link removal', () => {
  const request = (userId = 'u') => ({
    user: { id: userId }, params: { linkId: 'primary', id: 'primary' }, body: { passcode: 'pin' }
  } as unknown as Request);

  it('rejects non-scalar link IDs before reading or revoking a URL', async () => {
    const req = { ...request(), params: { linkId: ['primary'], id: ['primary'] } } as unknown as Request;
    for (const handler of [deleteMessageLink, getMessageByShareableLink, verifyMessagePasscode]) {
      const res = response();
      await handler(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    }
    expect(read).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('invalidates the original URL for viewing and verification without revoking a second link', async () => {
    const message = { id: 'm', senderid: 'u', passcode: 'pin', createdat: new Date() };
    const links = new Set(['primary', 'secondary']);
    let url = `${process.env.FRONTEND_URL}/m/primary`;
    tx.mockImplementation(async (sql: string, args: string[]) => {
      if (sql.startsWith('SELECT')) return rows(message);
      if (sql.startsWith('DELETE')) {
        links.delete(args[0]);
        return written;
      }
      if (sql.startsWith('UPDATE messages SET shareablelink')) {
        if (url.endsWith('/m/' + args[1])) url = 'revoked:m';
        return written;
      }
      return rows();
    });
    read.mockImplementation(async (sql: string, [value]: string[]) =>
      (sql.includes('message_links') ? links.has(value) : value === url) ? rows(message) : rows()
    );
    const req = request();
    const res = response();
    await deleteMessageLink(req, res);
    expect(res.status).toHaveBeenLastCalledWith(200);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining("'/m/' || $2"), ['m', 'primary']);
    expect(tx).toHaveBeenLastCalledWith('COMMIT');
    await getMessageByShareableLink(req, res);
    expect(res.status).toHaveBeenLastCalledWith(404);
    await verifyMessagePasscode(req, res);
    expect(res.status).toHaveBeenLastCalledWith(404);
    req.params.linkId = 'secondary';
    await getMessageByShareableLink(req, res);
    expect(res.status).toHaveBeenLastCalledWith(200);
  });

  it('lets only the owner revoke a URL left behind by an earlier deletion', async () => {
    const url = `${process.env.FRONTEND_URL}/m/primary`;
    let live = true;
    tx.mockImplementation(async (sql: string, args: string[]) => {
      if (!sql.startsWith('UPDATE messages')) return rows();
      if (!live || args[0] !== 'u' || args[1] !== url) return rows();
      live = false;
      return written;
    });
    read.mockImplementation(async (sql: string, [value]: string[]) =>
      live && sql.includes('WHERE shareablelink') && value === url
        ? rows({ id: 'm', passcode: 'pin', createdat: new Date() }) : rows()
    );
    const res = response();
    await deleteMessageLink(request('other'), res);
    expect(res.status).toHaveBeenLastCalledWith(404);
    await getMessageByShareableLink(request(), res);
    expect(res.status).toHaveBeenLastCalledWith(200);

    await deleteMessageLink(request(), res);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('WHERE senderid = $1 AND shareablelink = $2'), ['u', url]);
    expect(tx).toHaveBeenLastCalledWith('COMMIT');
    expect(res.status).toHaveBeenLastCalledWith(200);
    await getMessageByShareableLink(request(), res);
    expect(res.status).toHaveBeenLastCalledWith(404);
    await verifyMessagePasscode(request(), res);
    expect(res.status).toHaveBeenLastCalledWith(404);
    await deleteMessageLink(request(), res);
    expect(res.status).toHaveBeenLastCalledWith(404);
  });

  it('rolls back link removal and reports failure if URL revocation fails', async () => {
    tx.mockImplementation(async (sql: string) => {
      if (sql.startsWith('SELECT')) return rows({ id: 'm', senderid: 'u' });
      if (sql.startsWith('UPDATE messages')) throw new Error('write failed');
      return written;
    });
    const res = response();
    await deleteMessageLink(request(), res);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM message_links'), ['primary', 'm']);
    expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
    expect(tx).not.toHaveBeenCalledWith('COMMIT');
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'Failed to delete message link' });
  });
});

describe('one-time reaction initialization', () => {
  const request = (sessionid = 's', linkId: string | null = 'link') => ({
    params: { messageId: 'm' }, body: { sessionid, linkId, oneTake: true, recordingReady: true }
  } as unknown as Request);

  function setup({ monthly = 1, perMessage = 1, fail = '', missLinkUpdate = false, specialUsed = null as number | null, onetime = true } = {}) {
    const redemptions = new Map<string, string | null>();
    const reactions = new Map<string, string>();
    tx.mockImplementation(async (sql: string, args: string[]) => {
      if (fail && sql.includes(fail)) throw new Error('write failed');
      if (sql.includes('FROM messages')) return rows({
        senderid: 'u', max_reactions_allowed: perMessage, special_occasion_reactions_used: specialUsed
      });
      if (sql.includes('UPDATE messages SET special_occasion_reactions_used')) {
        if (specialUsed === null || specialUsed >= Number(args[1])) return rows();
        specialUsed++;
        return written;
      }
      if (sql.includes('FROM message_links')) return rows({
        onetime, viewed: redemptions.has(args[0]), redeemed_reaction_id: redemptions.get(args[0])
      });
      if (sql.includes('SELECT id FROM reactions')) {
        const id = reactions.get(args[1]);
        return id ? rows({ id }) : rows();
      }
      if (sql.includes('FROM users')) return rows({
        id: 'u', last_usage_reset_date: new Date(), max_reactions_per_month: monthly,
        reactions_received_this_month: reactions.size
      });
      if (sql.includes('COUNT(*)')) return rows({ count: String(reactions.size) });
      if (sql.includes('INSERT INTO reactions')) {
        const id = 'reaction-' + args[1];
        reactions.set(args[1], id);
        return rows({ id });
      }
      if (sql.includes('UPDATE message_links')) {
        if (missLinkUpdate) return rows();
        redemptions.set(args[0], args[2] ?? null);
      }
      return written;
    });
    return redemptions;
  }

  it('rejects a missing session before taking a connection', async () => {
    const res = response();
    await initReaction(request(''), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it.each([
    { recordingReady: undefined }, { recordingReady: false }, { recordingReady: 'true' },
    { oneTake: undefined }, { oneTake: false }, { oneTake: 'true' }
  ])('keeps the one-time link and monthly allowance available for an unready client %j', async flags => {
    const redemptions = setup();
    const req = request();
    Object.assign(req.body, flags);
    const res = response();
    await initReaction(req, res);
    expect(res.status).toHaveBeenLastCalledWith(400);
    expect(res.json).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'RECORDING_NOT_READY' }));
    expect(tx.mock.calls.some(([sql]) => /INSERT INTO|UPDATE (messages|users|message_links)/.test(sql))).toBe(false);
    expect(redemptions.size).toBe(0);

    // Completing the check on the same device still gets the last remaining slot.
    await initReaction(request(), res);
    expect(res.status).toHaveBeenLastCalledWith(201);
    expect(redemptions.get('link')).toBe('reaction-s');
  });

  it('does not spend the final Special Occasion slot on a failed readiness check', async () => {
    const redemptions = setup({ monthly: 0, specialUsed: 9 });
    const req = request();
    req.body.recordingReady = false;
    const res = response();
    await initReaction(req, res);
    expect(res.status).toHaveBeenLastCalledWith(400);
    expect(tx.mock.calls.some(([sql]) => /INSERT INTO|UPDATE (messages|users|message_links)/.test(sql))).toBe(false);
    expect(redemptions.size).toBe(0);
    await initReaction(request(), res);
    expect(res.status).toHaveBeenLastCalledWith(201);
  });

  it('retains legacy idempotent initialization for reusable links', async () => {
    const redemptions = setup({ onetime: false });
    const req = request();
    delete req.body.oneTake;
    delete req.body.recordingReady;
    const res = response();
    await initReaction(req, res);
    expect(res.status).toHaveBeenLastCalledWith(201);
    await initReaction(req, res);
    expect(res.status).toHaveBeenLastCalledWith(200);
    expect(res.json).toHaveBeenLastCalledWith({ reactionId: 'reaction-s' });
    expect(redemptions.size).toBe(0);
    expect(tx.mock.calls.filter(([sql]) => sql.includes('UPDATE users'))).toHaveLength(1);
  });

  it.each([{ monthly: 0 }, { perMessage: 0 }])('leaves the link unused at quota %j', async limits => {
    setup(limits);
    const res = response();
    await initReaction(request(), res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(tx.mock.calls.some(([sql]) => /INSERT INTO|UPDATE (users|message_links)/.test(sql))).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each(['INSERT INTO reactions', 'UPDATE users', 'UPDATE message_links'])('rolls back on %s failure', async fail => {
    setup({ fail });
    const res = response();
    await initReaction(request(), res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(tx).toHaveBeenNthCalledWith(1, 'BEGIN');
    expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
    expect(tx).not.toHaveBeenCalledWith('COMMIT');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('rolls back the reaction and quota if the one-time link update matches no row', async () => {
    setup({ missLinkUpdate: true });
    const res = response();
    await initReaction(request(), res);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO reactions'), ['m', 's']);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('UPDATE users'), ['u', false, expect.any(Date)]);
    expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
    expect(tx).not.toHaveBeenCalledWith('COMMIT');
    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('does not restart a recording after a lost response or allow another session', async () => {
    setup();
    const res = response();
    await initReaction(request(), res);
    expect(res.status).toHaveBeenLastCalledWith(201);
    expect(res.json).toHaveBeenLastCalledWith({ reactionId: 'reaction-s' });
    expect(tx).toHaveBeenLastCalledWith('COMMIT');
    await initReaction(request(), res);
    expect(res.status).toHaveBeenLastCalledWith(409);
    expect(res.json).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'REACTION_ALREADY_STARTED' }));
    await initReaction(request('other'), res);
    expect(res.status).toHaveBeenLastCalledWith(403);
    expect(res.json).toHaveBeenLastCalledWith({ error: 'Link expired' });
    for (const statement of ['INSERT INTO reactions', 'UPDATE users', 'UPDATE message_links']) {
      expect(tx.mock.calls.filter(([sql]) => sql.includes(statement))).toHaveLength(1);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('uses the final one-off reaction once even when the monthly plan is full', async () => {
    // Nine previous reactions have been deleted. Their slots must remain spent.
    setup({ monthly: 0, perMessage: 10, specialUsed: 9 });
    const res = response();
    await initReaction(request('last', 'first'), res);
    expect(res.status).toHaveBeenLastCalledWith(201);
    await initReaction(request('last', 'first'), res);
    expect(res.status).toHaveBeenLastCalledWith(409);
    await initReaction(request('other', 'second'), res);
    expect(res.status).toHaveBeenLastCalledWith(403);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('special_occasion_reactions_used < $2'), ['m', 10]);
    expect(tx.mock.calls.some(([sql]) => /FROM users|UPDATE users/.test(sql))).toBe(false);
    expect(tx.mock.calls.filter(([sql]) => sql.includes('INSERT INTO reactions'))).toHaveLength(1);
    expect(tx.mock.calls.filter(([sql]) => sql.includes('UPDATE message_links'))).toHaveLength(1);
  });

  it('rolls back the first one-off slot if the reaction write fails', async () => {
    setup({ monthly: 0, specialUsed: 0, fail: 'INSERT INTO reactions' });
    const res = response();
    await initReaction(request(), res);
    expect(res.status).toHaveBeenLastCalledWith(500);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('special_occasion_reactions_used + 1'), ['m', 10]);
    expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
  });

  it('rejects non-string link IDs before looking up a reaction', async () => {
    const req = request();
    req.body.linkId = ['link'];
    const res = response();
    await initReaction(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('distinguishes a lost response from a different expired link even when both quotas are full', async () => {
    const redemptions = setup({ monthly: 2, perMessage: 2 });
    const res = response();
    await initReaction(request('a', 'x'), res);
    expect(res.status).toHaveBeenLastCalledWith(201);
    await initReaction(request('b', 'y'), res);
    expect(res.status).toHaveBeenLastCalledWith(201);
    tx.mockClear();
    await initReaction(request('b', 'y'), res);
    expect(res.status).toHaveBeenLastCalledWith(409);
    expect(res.json).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'REACTION_ALREADY_STARTED' }));
    await initReaction(request('a', 'y'), res);
    expect(res.status).toHaveBeenLastCalledWith(403);
    expect(res.json).toHaveBeenLastCalledWith({ error: 'Link expired' });
    redemptions.set('legacy', null);
    await initReaction(request('b', 'legacy'), res);
    expect(res.status).toHaveBeenLastCalledWith(403);
    await initReaction(request('a', null), res);
    expect(res.status).toHaveBeenLastCalledWith(400);
    expect(tx.mock.calls.some(([sql]) => /INSERT INTO|UPDATE (users|message_links)/.test(sql))).toBe(false);
  });

  it('blocks a second start even if the client omits the first-take and readiness flags', async () => {
    setup();
    const req = request();
    const res = response();
    await initReaction(req, res);
    expect(res.status).toHaveBeenLastCalledWith(201);
    delete req.body.oneTake;
    delete req.body.recordingReady;
    await initReaction(req, res);
    expect(res.status).toHaveBeenLastCalledWith(409);
    expect(res.json).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'REACTION_ALREADY_STARTED' }));
    expect(tx.mock.calls.filter(([sql]) => sql.includes('INSERT INTO reactions'))).toHaveLength(1);
  });

  it('rejects a missing passcode even when a valid link is supplied', async () => {
    process.env.JWT_SECRET = 'test-only';
    tx.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM messages')) return rows({ id: 'm', senderid: 'u', passcode: 'pin' });
      if (sql.includes('passcode_attempt_delay')) return rows({ delay: 0 });
      if (sql.includes('FROM message_links')) return rows({ onetime: true });
      return written;
    });
    const res = response();
    await initReaction(request(), res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(tx.mock.calls.some(([sql]) => /INSERT INTO|UPDATE /.test(sql))).toBe(false);
  });

  it('counts the first reaction after a month-end sender lock wait exactly once', async () => {
    const before = new Date(2026, 11, 31, 23, 59, 59);
    const after = new Date(2027, 0, 1, 0, 0, 1);
    jest.useFakeTimers({ now: before });
    try {
      let resetDate = before;
      let received = 1;
      let transactionStart = before;
      tx.mockImplementation(async (sql: string, args: unknown[]) => {
        if (sql === 'BEGIN') transactionStart = new Date();
        if (sql.includes('FROM messages')) return rows({ senderid: 'u', max_reactions_allowed: null });
        if (sql.includes('FROM message_links')) return rows({ onetime: false });
        if (sql.includes('FROM reactions')) return rows();
        if (sql.includes('FROM users')) {
          jest.setSystemTime(after);
          return rows({
            id: 'u', last_usage_reset_date: resetDate, max_reactions_per_month: 1,
            reactions_received_this_month: received
          });
        }
        if (sql.includes('INSERT INTO reactions')) return rows({ id: 'r' });
        if (sql.includes('UPDATE users')) {
          received = args[1] ? 1 : received + 1;
          if (args[1]) resetDate = sql.includes('THEN NOW()') ? transactionStart : args[2] as Date;
        }
        return written;
      });
      const res = response();
      await initReaction(request('a'), res);
      expect(res.status).toHaveBeenLastCalledWith(201);
      await initReaction(request('b'), res);
      expect(res.status).toHaveBeenLastCalledWith(403);
      expect(resetDate).toEqual(after);
      expect(tx.mock.calls.filter(([sql]) => sql.includes('INSERT INTO reactions'))).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('media reply persistence', () => {
  const request = (length: number) => ({
    params: { id: 'r' }, body: { text: 'a'.repeat(length) }, file: { buffer: Buffer.from('video'), size: 5 }
  } as unknown as Request);

  beforeEach(() => {
    read.mockResolvedValueOnce(rows({ messageid: 'm' })).mockResolvedValueOnce(rows({ moderate_videos: false }));
    upload.mockResolvedValue({ secure_url: 'video', thumbnail_url: 'thumbnail', duration: 2.4 });
  });

  it('rejects 501 characters before upload', async () => {
    const res = response();
    await recordMediaReply(request(501), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(upload).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['INSERT INTO replies', 'UPDATE messages'])('cleans up the upload after %s fails', async fail => {
    tx.mockImplementation(async (sql: string) => {
      if (sql.includes(fail)) throw new Error('write failed');
      return written;
    });
    const res = response();
    await recordMediaReply(request(500), res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('video');
  });

  it('queues the failed reply upload if immediate deletion also fails', async () => {
    const url = 'https://res.cloudinary.com/test/video/upload/v1/reply_media/failed.mp4';
    upload.mockResolvedValueOnce({ secure_url: url, duration: 2 });
    tx.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO replies')) throw new Error('write failed');
      return written;
    });
    remove.mockRejectedValueOnce(new Error('media service offline'));
    const res = response();
    await recordMediaReply(request(500), res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
    expect(remove).toHaveBeenCalledWith(url);
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO pending_media_deletions'), [[url]]);
  });

  it('keeps a saved reply if the commit acknowledgement was lost', async () => {
    tx.mockImplementation(async (sql: string) => {
      if (sql === 'COMMIT') throw new Error('connection lost');
      return written;
    });
    read.mockResolvedValueOnce(rows({}));
    const res = response();
    await recordMediaReply(request(500), res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(read).toHaveBeenLastCalledWith(expect.stringContaining('FROM replies'), ['r', 'video']);
    expect(remove).not.toHaveBeenCalled();
  });

  it.each([true, false])('preserves media after a lost commit and failed rollback (later visible: %s)', async visible => {
    tx.mockImplementation(async (sql: string) => {
      if (sql === 'COMMIT' || sql === 'ROLLBACK') throw new Error('connection lost');
      return written;
    });
    read.mockResolvedValueOnce(rows()).mockResolvedValueOnce(visible ? rows({}) : rows());
    const res = response();
    await recordMediaReply(request(500), res);
    expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
    expect(release).toHaveBeenCalledWith(true);
    expect(remove).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(visible ? 200 : 500);
  });
});
