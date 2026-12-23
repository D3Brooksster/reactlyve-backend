import type { Request, Response } from 'express';
import pool, { query } from '../config/database.config';
import { deleteFromCloudinary, uploadVideoToCloudinary } from '../utils/cloudinaryUtils';
import { recordTextReply, sendMessage, uploadReactionVideo } from './messageController';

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

function send() {
  return new Promise<Response>(resolve => {
    const res = response();
    (res.json as jest.Mock).mockImplementation(() => resolve(res));
    sendMessage(request(), res);
  });
}

describe('message sends', () => {
  function setup(fail = '', account = sender) {
    tx.mockImplementation(async (sql: string) => {
      if (fail && sql.includes(fail)) throw new Error('database failure');
      if (sql.includes('FROM users')) return rows(account);
      if (sql.includes('INSERT INTO messages')) return rows({
        id: 'm', createdat: new Date(), updatedat: new Date(), shareablelink: 'url'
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
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('reactions_received_this_month'), ['u', 1, true]);
    expect(tx).toHaveBeenLastCalledWith('COMMIT');
    expect(remove).not.toHaveBeenCalled();
  });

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
      if (sql.includes('FROM reactions')) return problem === 'missing reaction' ? rows() : rows({ videourl: oldVideo });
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

  it('queues only the superseded file inside a successful replacement', async () => {
    tx.mockImplementation(async (sql: string) => sql.includes('FROM reactions')
      ? rows({ videourl: oldVideo, original_videourl: oldVideo }) : written);
    const res = response();
    await uploadReactionVideo(request(), res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO pending_media_deletions'), [[oldVideo]]);
    expect(tx).toHaveBeenLastCalledWith('COMMIT');
    expect(remove).not.toHaveBeenCalled();
  });
});
