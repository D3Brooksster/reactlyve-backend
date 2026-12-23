import type { PoolClient } from 'pg';
import { inTransaction } from './transaction';
import { discardUpload } from '../jobs/mediaCleanup';

// Keep the network upload outside the transaction. If COMMIT loses its
// acknowledgement, verify the exact write on a fresh connection before cleanup.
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
      // If verification itself fails we cannot safely delete the asset.
      if (await wasSaved(completed.value)) return completed.value;
    }
    if (url) await discardUpload(url);
    throw error;
  }
}
