import { setTimeout as delay } from 'node:timers/promises';
import type { PoolClient } from 'pg';
import { inTransaction } from './transaction';
import { discardUpload } from '../jobs/mediaCleanup';

// Keep the network upload outside the transaction. Only discard it if
// the write failed before COMMIT could be sent.
export async function persistUpload<T>(
  url: string | null,
  write: (client: PoolClient) => Promise<T>,
  wasSaved: (value: T) => Promise<boolean>
): Promise<T> {
  let completed: { value: T } | undefined;
  try {
    return await inTransaction(async client => {
      const value = await write(client);
      completed = { value };
      return value;
    });
  } catch (error) {
    if (completed) {
      // A fresh connection can race a still-running COMMIT. Give it one
      // more chance to confirm success. An empty read never proves rollback.
      if (await wasSaved(completed.value)) return completed.value;
      await delay(100);
      if (await wasSaved(completed.value)) return completed.value;
      throw error;
    }
    if (url) await discardUpload(url);
    throw error;
  }
}
