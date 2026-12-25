import { query } from '../config/database.config';
import { deleteAccount } from '../utils/deleteAccount';
import { log } from '../utils/logger';

export async function deleteInactiveAccounts(): Promise<void> {
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - 12);
  const { rows } = await query(
    'SELECT id FROM users WHERE COALESCE(last_login, created_at) < $1',
    [cutoff]
  );
  const batchSize = 5;
  let failed = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize);
    const results = await Promise.allSettled(batch.map(user => deleteAccount(user.id, cutoff)));
    for (const result of results) {
      if (result.status === 'rejected') {
        failed++;
        console.error('Inactive account removal failed', result.reason);
      }
    }
  }
  if (failed) throw new Error(`Failed to remove ${failed} inactive accounts`);
  log('Inactive account cleanup job completed.');
}
