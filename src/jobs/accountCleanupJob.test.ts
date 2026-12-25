import type { Request, Response } from 'express';
import pool, { query } from '../config/database.config';
import { deleteFromCloudinary } from '../utils/cloudinaryUtils';
import { deleteAccount } from '../utils/deleteAccount';
import { deleteMyAccount } from '../controllers/userProfileController';
import { removeUser } from '../controllers/adminController';
import { deleteInactiveAccounts } from './accountCleanupJob';
import { discardUpload, drainMediaQueue } from './mediaCleanup';

jest.mock('../config/database.config', () => ({
  __esModule: true, default: { connect: jest.fn(), query: jest.fn() }, query: jest.fn()
}));
jest.mock('../utils/cloudinaryUtils', () => ({ deleteFromCloudinary: jest.fn() }));

const tx = jest.fn();
const release = jest.fn();
const queue = pool.query as jest.Mock;
const remove = deleteFromCloudinary as jest.Mock;
const media = (name: string) => 'https://res.cloudinary.com/test/video/upload/v1/' + name + '.mp4';
const rows = (...items: object[]) => ({ rows: items, rowCount: items.length });
const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response);
const req = (user: string) => ({ user: { id: user }, params: { userId: 'u' } } as unknown as Request);

function account(failure = '') {
  tx.mockImplementation(async (sql: string) => {
    if (failure && sql.includes(failure)) throw new Error('database unavailable');
    if (sql.includes('FROM users WHERE') && sql.includes('FOR UPDATE')) return rows({ picture: 'https://example.org/user.png' });
    if (sql.startsWith('SELECT id FROM messages')) return rows({ id: 'm' });
    if (sql.startsWith('SELECT id FROM reactions')) return rows({ id: 'r' });
    if (sql.includes('DELETE FROM replies')) return rows({ mediaurl: media('reply') });
    if (sql.includes('DELETE FROM reactions')) return rows({ videourl: media('reaction'), original_videourl: media('reaction') });
    if (sql.includes('DELETE FROM messages')) return rows({ imageurl: media('video'), original_imageurl: media('original') });
    return rows({});
  });
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  (pool.connect as jest.Mock).mockResolvedValue({ query: tx, release });
});
afterEach(() => { jest.restoreAllMocks(); });

describe('account deletion', () => {
  it.each(['self', 'admin'])('queues all owned media in one transaction for %s deletion', async actor => {
    account();
    const res = response();
    if (actor === 'self') await deleteMyAccount(req('u'), res);
    else await removeUser(req('admin'), res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(tx).toHaveBeenNthCalledWith(1, 'BEGIN');
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO pending_media_deletions'), [
      [media('video'), media('original'), media('reaction'), media('reply')]
    ]);
    expect(tx).toHaveBeenLastCalledWith('COMMIT');
    expect(query).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each(['DELETE FROM users', 'INSERT INTO pending_media_deletions', 'COMMIT'])(
    'does not delete files if %s fails', async stage => {
      account(stage);
      const res = response();
      await deleteMyAccount(req('u'), res);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(tx).toHaveBeenLastCalledWith('ROLLBACK');
      expect(remove).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    }
  );

  it('does not remove an administrator through their own admin action', async () => {
    const res = response();
    await removeUser(req('u'), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('skips users who became active after the daily scan', async () => {
    (query as jest.Mock).mockResolvedValueOnce(rows({ id: 'u' }));
    tx.mockResolvedValue(rows());
    await deleteInactiveAccounts();
    const cutoff = (query as jest.Mock).mock.calls[0][1][0];
    expect(tx).toHaveBeenCalledWith(expect.stringContaining('COALESCE(last_login, created_at) < $2'), ['u', cutoff]);
    expect(tx.mock.calls.some(([sql]) => sql.includes('DELETE'))).toBe(false);
    expect(remove).not.toHaveBeenCalled();
  });

  it('returns false for a missing user without touching any media', async () => {
    tx.mockResolvedValue(rows());
    await expect(deleteAccount('missing')).resolves.toBe(false);
    expect(tx).toHaveBeenLastCalledWith('COMMIT');
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('deferred media cleanup', () => {
  it('retains a failed deletion and acknowledges only successful work', async () => {
    const first = media('failed');
    const second = media('done');
    queue.mockResolvedValueOnce(rows({ url: first }, { url: second })).mockResolvedValue(rows());
    remove.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ result: 'ok' });
    await drainMediaQueue();
    expect(queue).toHaveBeenNthCalledWith(1, expect.stringContaining('FOR UPDATE SKIP LOCKED'));
    expect(queue).toHaveBeenCalledTimes(2);
    expect(queue).toHaveBeenLastCalledWith(expect.stringContaining('DELETE FROM pending_media_deletions'), [second]);

    queue.mockResolvedValueOnce(rows({ url: first }));
    remove.mockResolvedValueOnce({ result: 'not found' });
    await drainMediaQueue();
    expect(queue).toHaveBeenLastCalledWith(expect.stringContaining('DELETE FROM pending_media_deletions'), [first]);
  });

  it('queues an orphan when immediate cleanup of a rejected upload fails', async () => {
    remove.mockRejectedValueOnce(new Error('offline'));
    await discardUpload(media('orphan'));
    expect(queue).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO pending_media_deletions'), [[media('orphan')]]);
  });
});
