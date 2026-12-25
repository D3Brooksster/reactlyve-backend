import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import pool from '../config/database.config';
import { deleteFromCloudinary } from '../utils/cloudinaryUtils';

export async function queueMediaDeletion(client: Pick<PoolClient, 'query'>, urls: (string | null | undefined)[]) {
  const unique = [...new Set(urls.filter((url): url is string => !!url && /^https?:\/\/res\.cloudinary\.com\//i.test(url)))];
  if (!unique.length) return;
  await client.query(
    `INSERT INTO pending_media_deletions (url)
     SELECT unnest($1::text[]) ON CONFLICT (url) DO NOTHING`,
    [unique]
  );
}

// A failed database write may also leave a fresh upload to reclaim.
export async function discardUpload(url: string) {
  try {
    await deleteFromCloudinary(url);
  } catch {
    try {
      await queueMediaDeletion(pool, [url]);
    } catch (error) {
      console.error('Unable to queue failed upload for cleanup', error);
    }
  }
}

export async function drainMediaQueue() {
  // Lease a small batch. A crash, a transient failure or an unacknowledged
  // deletion leaves the row eligible for a later attempt. No locks span HTTP.
  const { rows } = await pool.query<{ url: string }>(
    `WITH due AS (
       SELECT url FROM pending_media_deletions WHERE available_at <= NOW()
       ORDER BY available_at LIMIT 25 FOR UPDATE SKIP LOCKED
     )
     UPDATE pending_media_deletions AS pending
     SET available_at = NOW() + INTERVAL '5 minutes'
     FROM due WHERE pending.url = due.url RETURNING pending.url`
  );
  for (const { url } of rows) {
    try {
      await deleteFromCloudinary(url);
      await pool.query('DELETE FROM pending_media_deletions WHERE url = $1', [url]);
    } catch {
      console.warn('Cloudinary cleanup deferred until the next retry');
    }
  }
}

export function startMediaCleanup() {
  let ready = false;
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      if (!ready) {
        const migration = join(__dirname, '../../migrations/202612231900_pending_media_deletions.sql');
        await pool.query(await readFile(migration, 'utf8'));
        ready = true;
      }
      await drainMediaQueue();
    } catch (error) {
      console.error('Media cleanup worker failed', error);
    } finally {
      running = false;
    }
  }
  void tick();
  setInterval(tick, 60_000).unref();
}
