import type { PoolClient } from 'pg';
import pool from '../config/database.config';

export async function inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // A broken connection must not be returned to the pool.
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
