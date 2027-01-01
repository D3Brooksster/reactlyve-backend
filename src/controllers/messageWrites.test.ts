import { createHash } from 'node:crypto';
import { readPasscode, sealPasscode } from '../utils/messagePasscodes';
import type { Request, Response } from 'express';
import pool, { query } from '../config/database.config';
import { deleteFromCloudinary, uploadVideoToCloudinary } from '../utils/cloudinaryUtils';
import { createMessageLink, recordTextReply, sendMessage, uploadReactionVideo } from './messageController';

jest.mock('../config/database.config', () => ({
  __esModule: true, default: { connect: jest.fn(), query: jest.fn() }, query: jest.fn()
}));
jest.mock('../utils/cloudinaryUtils', () => ({
  deleteFromCloudinary: jest.fn(), uploadVideoToCloudinary: jest.fn()
}));
jest.mock('multer', () => Object.assign(
  () => ({ single: () => (_req: Request, _res: Response, next: () => void) => next() }),
  { memoryStorage: jest.fn() }
));
jest.mock('dotenv/config', () => ({}));

const tx = jest.fn();
const read = query as jest.Mock;
const connect = pool.connect as jest.Mock;
const upload = uploadVideoToCloudinary as jest.Mock;
const remove = deleteFromCloudinary as jest.Mock;
const video = 'https://res.cloudinary.com/test/video/upload/v2/new.mp4';
const oldVideo = 'https://res.cloudinary.com/test/video/upload/v1/old.mp4';
const written = { rows: [], rowCount: 1 };
const rows = (...items: object[]) => ({ rows: items, rowCount: items.length });
const sender = { max_messages_per_month: 1, current_messages_this_month: 0, last_usage_reset_date: new Date() };

const request = () => ({
  params: { reactionId: 'r', id: 'r' },
  body: { content: 'test', text: ' reply ', onetime: 'true' },
  user: { id: 'u', ...sender },
  file: { buffer: Buffer.from('video'), mimetype: 'video/mp4', size: 5 }
} as unknown as Request);

const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response);

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  connect.mockResolvedValue({ query: tx, release: jest.fn() });
  upload.mockResolvedValue({ secure_url: video, thumbnail_url: 'thumb', duration: 4 });
});
afterEach(() => { jest.restoreAllMocks(); });

function send(req = request()) {
  return new Promise<Response>(resolve => {
    const res = response();
    (res.json as jest.Mock).mockImplementation(() => resolve(res));
    sendMessage(req, res);
  });
}

describe('message sends', () => {
  function setup(fail = '', account: object = sender, existing?: object) {
    tx.mockImplementation(async (sql: string, args: unknown[]) => {
      if (fail && sql.includes(fail)) throw new Error('database failure');
      if (sql.includes('FROM users')) return rows(account);
      if (sql.includes('FROM messages')) return existing ? rows(existing) : rows();
      if (sql.includes('INSERT INTO messages')) return rows({
        id: 'm', createdat: new Date(), updatedat: new Date(), shareablelink: 'url',
        max_reactions_allowed: args[8], single_use_only: args[12], special_occasion_reactions_used: args[13]
      });
      return written;
    });
  }

  it.each(['INSERT INTO messages', 'INSERT INTO message_links', 'UPDATE users'])(
    'rolls back the entire send and removes the upload if %s fails', async fail => {
      setup(fail);
      const res = await send();
      expect(res.status).toHaveBeenCalledWith(500);
      expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
      expect(tx).not.toHaveBeenCalledWith('COMMIT');
      expect(remove).toHaveBeenCalledWith(video);
    }
  );

  it('saves the one-time-only rule and forces the first link to be single use', async () => {
    setup();
    const req = request();
    req.body = { content: 'hello', singleUseOnly: 'true', onetime: 'false' };
    const res = await send(req);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ singleUseOnly: true, onetime: true }));
    expect(tx.mock.calls.find(([sql]) => sql.includes('INSERT INTO messages'))?.[1][12]).toBe(true);
    expect(tx.mock.calls.find(([sql]) => sql.includes('INSERT INTO message_links'))?.[1][2]).toBe(true);
  });

  it('encrypts the code once and omits it from the link insert', async () => {
    setup();
    process.env.MESSAGE_PASSCODE_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
    const req = request();
    req.body.passcode = 'secret for a link';
    const res = await send(req);
    expect(res.status).toHaveBeenCalledWith(201);
    const args = tx.mock.calls.find(([sql]) => sql.includes('INSERT INTO messages'))![1];
    expect(args).not.toContain(req.body.passcode);
    expect(readPasscode({ id: args[15], passcode: args[3], passcode_encrypted: true })).toBe(req.body.passcode);
    const link = tx.mock.calls.find(([sql]) => sql.includes('INSERT INTO message_links'))!;
    expect(link[0]).not.toContain('passcode');
    expect(link[1]).not.toContain(req.body.passcode);
  });

  it('checks the locked quota even when the request snapshot has one slot left', async () => {
    setup('', { ...sender, current_messages_this_month: 1 });
    const res = await send();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('FOR UPDATE'), ['u']);
    expect(tx.mock.calls.some(([sql]) => sql.includes('INSERT'))).toBe(false);
    expect(remove).toHaveBeenCalledWith(video);
  });

  it('resets both monthly counters in the transaction and counts the new message', async () => {
    setup('', { ...sender, current_messages_this_month: 1, last_usage_reset_date: new Date(0) });
    const res = await send();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('reactions_received_this_month'),
      ['u', 1, true, expect.any(Date)]);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('last_usage_reset_date = CASE WHEN $3 THEN $4'),
      expect.any(Array));
    expect(tx).toHaveBeenLastCalledWith('COMMIT');
    expect(remove).not.toHaveBeenCalled();
  });

  const key = '47866522-acbf-4dda-817f-371e164d6660';
  const full = { ...sender, current_messages_this_month: 1, special_occasion_credits: 1 };
  function occasionRequest() {
    const req = request();
    Object.assign(req.user!, full, { role: 'guest' });
    req.body = { content: 'test', useSpecialOccasion: 'true', specialOccasionRequestId: key, singleUseOnly: 'true' };
    return req;
  }
  const saved = {
    id: 'saved', content: 'test', passcode: null, original_onetime: true, single_use_only: true,
    media_size: 5, mediatype: 'video', reaction_length: 15, special_occasion_reactions_used: 0,
    max_reactions_allowed: 10, shareablelink: 'https://example.org/m/abc', updatedat: new Date(), createdat: new Date()
  };

  it('sends a one-off surprise after exhausting the base plan and debits only the credit', async () => {
    setup('', full);
    read.mockResolvedValueOnce(rows());
    const res = await send(occasionRequest());
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ specialOccasion: true, maxReactionsAllowed: 10 }));
    expect(tx.mock.calls.find(([sql]) => sql.includes('INSERT INTO messages'))?.[1].slice(13, 15)).toEqual([0, key]);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('special_occasion_credits - 1'), ['u']);
    expect(tx.mock.calls.some(([sql]) => sql.includes('SET current_messages_this_month'))).toBe(false);
    expect(tx).toHaveBeenLastCalledWith('COMMIT');
  });

  it('never spends a credit implicitly and ignores user-supplied quotas', async () => {
    setup('', { ...sender, special_occasion_credits: 1, max_reactions_per_message: 5 });
    const req = request();
    req.body.max_reactions_allowed = 99;
    req.body.special_occasion_reactions_used = 0;
    const res = await send(req);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ specialOccasion: false, maxReactionsAllowed: 5 }));
    expect(tx.mock.calls.some(([sql]) => sql.includes('SET special_occasion_credits'))).toBe(false);
  });

  it('requires a stable key before uploading a one-off surprise', async () => {
    const req = occasionRequest();
    delete req.body.specialOccasionRequestId;
    expect((await send(req)).status).toHaveBeenCalledWith(400);
    expect(upload).not.toHaveBeenCalled();
  });

  it('denies overlapping sends after another request spent the final credit', async () => {
    setup('', { ...sender, special_occasion_credits: 0 });
    read.mockResolvedValueOnce(rows());
    expect((await send(occasionRequest())).status).toHaveBeenCalledWith(403);
    expect(tx.mock.calls.some(([sql]) => sql.includes('INSERT INTO messages'))).toBe(false);
    expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
    expect(remove).toHaveBeenCalledWith(video);
  });

  it('rolls back a special send when the credit write fails', async () => {
    setup('UPDATE users', full);
    read.mockResolvedValueOnce(rows());
    expect((await send(occasionRequest())).status).toHaveBeenCalledWith(500);
    expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
    expect(remove).toHaveBeenCalledWith(video);
  });

  it('returns the first link on retry after the credit was spent without uploading again', async () => {
    process.env.MESSAGE_PASSCODE_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
    read.mockResolvedValueOnce(rows({ ...saved, passcode: sealPasscode(saved.id, 'a code'), passcode_encrypted: true }));
    const req = occasionRequest();
    req.body.passcode = 'a code';
    Object.assign(req.user!, { special_occasion_credits: 0 });
    const res = await send(req);
    expect(read).toHaveBeenCalledWith(expect.stringContaining('m.senderid = $1 AND m.special_occasion_request_id = $2'), ['u', key]);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ id: saved.id, shareableLink: saved.shareablelink }));
    expect(upload).not.toHaveBeenCalled();
    expect(tx).not.toHaveBeenCalled();
  });

  it('cleans up a concurrent duplicate upload and returns the original without issuing new links', async () => {
    read.mockResolvedValueOnce(rows());
    setup('', { ...full, special_occasion_credits: 0 }, saved);
    const res = await send(occasionRequest());
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ id: saved.id }));
    expect(tx.mock.calls.some(([sql]) => sql.includes('INSERT INTO'))).toBe(false);
    expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
    expect(remove).toHaveBeenCalledWith(video);
  });

  it.each([{ shareablelink: 'revoked:abc' }, { original_viewed: true }, { content: 'different' }])(
    'refuses a changed or revoked one-off request %j', async changes => {
      read.mockResolvedValueOnce(rows({ ...saved, ...changes }));
      expect((await send(occasionRequest())).status).toHaveBeenCalledWith(409);
      expect(upload).not.toHaveBeenCalled();
    }
  );

  it('reconciles an acknowledged insert followed by a lost commit response', async () => {
    setup('COMMIT');
    read.mockResolvedValueOnce(rows({}));
    const res = await send();
    expect(res.status).toHaveBeenCalledWith(201);
    expect(remove).not.toHaveBeenCalled();
  });

  it('keeps an upload if the outcome cannot be checked', async () => {
    setup('COMMIT');
    read.mockRejectedValueOnce(new Error('database unavailable'));
    const res = await send();
    expect(res.status).toHaveBeenCalledWith(500);
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('idempotent one-time links', () => {
  const key = 'bb38e775-6790-4d0c-89ca-7344f35419a2';
  async function create(idempotencyKey?: unknown) {
    const req = request();
    req.body.idempotencyKey = idempotencyKey;
    const res = response();
    await createMessageLink(req, res);
    return res;
  }

  it('returns the winning URL when a delayed insert loses to a retry', async () => {
    const stored = new Map<string, string>();
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    read.mockImplementation(async (sql: string, args: string[]) => {
      if (sql.includes('FROM messages')) return rows({ id: 'm', senderid: 'u' });
      if (sql.includes('INSERT INTO message_links')) {
        expect(sql).toContain('ON CONFLICT (id) DO NOTHING');
        expect(args[0]).toBe(key);
        if (first) {
          first = false;
          await delayed;
        }
        if (stored.has(args[0])) return rows();
        stored.set(args[0], args[2]);
        return rows({ link_id: args[2] });
      }
      return rows({ link_id: stored.get(args[0]) });
    });
    const original = create(key);
    const retry = await create(key);
    release();
    const late = await original;
    expect(stored.size).toBe(1);
    expect(retry.status).toHaveBeenCalledWith(201);
    expect(late.status).toHaveBeenCalledWith(200);
    expect(late.json).toHaveBeenCalledWith((retry.json as jest.Mock).mock.calls[0][0]);
  });

  it('never returns a conflicting key from another message or link type', async () => {
    read.mockResolvedValueOnce(rows({ id: 'm', senderid: 'u' }))
      .mockResolvedValueOnce(rows()).mockResolvedValueOnce(rows());
    const res = await create(key);
    expect(read).toHaveBeenLastCalledWith(
      expect.stringContaining('WHERE id = $1 AND message_id = $2 AND onetime = $3'), [key, 'm', true]
    );
    expect(res.status).toHaveBeenCalledWith(409);
  });

  it('prevents later reusable links on one-time-only messages', async () => {
    read.mockResolvedValueOnce(rows({ id: 'r', senderid: 'u', single_use_only: true }));
    const req = request();
    req.body.onetime = false;
    const res = response();
    await createMessageLink(req, res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed keys before writing', async () => {
    const res = await create([key]);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(read).not.toHaveBeenCalled();
  });

  it('still creates independent links for clients without keys', async () => {
    read.mockImplementation(async (sql: string, args: string[]) => sql.includes('FROM messages')
      ? rows({ id: 'm', senderid: 'u' }) : rows({ link_id: args[2] }));
    const first = await create();
    const second = await create();
    expect(first.status).toHaveBeenCalledWith(201);
    expect(second.status).toHaveBeenCalledWith(201);
    expect(read.mock.calls[1][1][0]).not.toBe(read.mock.calls[3][1][0]);
  });
});

describe('text replies', () => {
  it.each(['INSERT INTO replies', 'UPDATE messages'])('rolls back both writes when %s fails', async fail => {
    tx.mockImplementation(async (sql: string) => {
      if (sql.includes(fail)) throw new Error('database failure');
      return sql.startsWith('SELECT') ? rows({ messageid: 'm' }) : written;
    });
    const res = response();
    await recordTextReply(request(), res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
    expect(read).not.toHaveBeenCalled();
  });

  it('only confirms a saved, trimmed reply with a matching parent', async () => {
    tx.mockImplementation(async (sql: string) => sql.startsWith('SELECT') ? rows({ messageid: 'm' }) : written);
    const res = response();
    await recordTextReply(request(), res);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO replies'), ['r', 'reply']);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('UPDATE messages'), ['m']);
    expect(tx).toHaveBeenLastCalledWith('COMMIT');
    expect(res.status).toHaveBeenCalledWith(200);
  });
});

describe('reaction video persistence', () => {
  beforeEach(() => {
    read.mockResolvedValueOnce(rows({ messageid: 'm' })).mockResolvedValueOnce(rows({ moderate_videos: false }));
  });

  it.each(['missing reaction', 'zero updates', 'database failure'])('does not report success on %s', async problem => {
    tx.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM reactions')) return problem === 'missing reaction' ? rows() : rows({ videourl: null });
      if (sql.includes('UPDATE reactions')) {
        if (problem === 'database failure') throw new Error('database failure');
        return rows();
      }
      return written;
    });
    const res = response();
    await uploadReactionVideo(request(), res);
    expect(res.status).toHaveBeenCalledWith(problem === 'database failure' ? 500 : 404);
    expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(video);
  });

  const digest = createHash('sha256').update('video').digest('hex');

  it('stores the digest with the first clip', async () => {
    tx.mockImplementation(async (sql: string) => sql.includes('FROM reactions') ? rows({ videourl: null }) : written);
    const res = response();
    await uploadReactionVideo(request(), res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('upload_sha256 = $8'), expect.arrayContaining([digest]));
    expect(tx).toHaveBeenLastCalledWith('COMMIT');
    expect(remove).not.toHaveBeenCalled();
  });

  it.each([
    [digest, 200], ['another', 409], [null, 409]
  ])('checks a saved recording (%s) before sending anything to storage', async (saved, status) => {
    read.mockReset().mockResolvedValueOnce(rows({ messageid: 'm', videourl: oldVideo, upload_sha256: saved }));
    const res = response();
    await uploadReactionVideo(request(), res);
    expect(res.status).toHaveBeenCalledWith(status);
    if (status === 200) expect(res.json).toHaveBeenCalledWith({ success: true, alreadyUploaded: true });
    expect(upload).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it('keeps the winning clip when a different upload finishes concurrently', async () => {
    tx.mockImplementation(async (sql: string) => sql.includes('FROM reactions')
      ? rows({ videourl: oldVideo, original_videourl: oldVideo }) : written);
    const res = response();
    await uploadReactionVideo(request(), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
    expect(tx.mock.calls.some(([sql]) => sql.includes('UPDATE reactions'))).toBe(false);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(video);
  });

  it('acknowledges a retry racing the original upload and discards only the duplicate', async () => {
    tx.mockImplementation(async (sql: string) => sql.includes('FROM reactions')
      ? rows({ videourl: oldVideo, original_videourl: oldVideo, upload_sha256: digest }) : written);
    const res = response();
    await uploadReactionVideo(request(), res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ success: true, alreadyUploaded: true });
    expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
    expect(tx.mock.calls.some(([sql]) => sql.includes('UPDATE reactions'))).toBe(false);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(video);
  });

  it('confirms the first recording after a lost commit response without deleting it', async () => {
    tx.mockImplementation(async (sql: string) => {
      if (sql === 'COMMIT') throw new Error('connection lost');
      return sql.includes('FROM reactions') ? rows({ videourl: null }) : written;
    });
    read.mockResolvedValueOnce(rows({}));
    const res = response();
    await uploadReactionVideo(request(), res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(read).toHaveBeenLastCalledWith(expect.stringContaining('original_videourl = $2'), ['r', video]);
    expect(remove).not.toHaveBeenCalled();
  });
});
