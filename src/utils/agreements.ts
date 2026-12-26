import { randomUUID } from 'node:crypto';
import { query } from '../config/database.config';
import type { AccountAgreements, AppUser } from '../entity/User';
import { cachedPolicies, confirmPolicy, Policy, samePolicy, signupEnabled, SignupError } from './acceptThis';
import { inTransaction } from './transaction';

export function outstanding(policies: Policy[], proof?: AccountAgreements | null) {
  return policies.filter(policy => !proof?.receipts.some(receipt => samePolicy(receipt, policy)));
}

export async function policyReview(user: AppUser) {
  if (!signupEnabled()) return undefined;
  try {
    const due = outstanding(await cachedPolicies(), user.signup_agreements);
    return due.length ? 'required' : 'current';
  } catch {
    return 'unavailable';
  }
}

// Older accounts have no reference. Concurrent review tabs must share one.
export async function accountReference(user: AppUser): Promise<string> {
  if (user.signup_agreements) return user.signup_agreements.reference;
  const { rows: [row] } = await query(
    `UPDATE users SET signup_agreements = COALESCE(signup_agreements, $2::jsonb)
     WHERE id = $1 RETURNING signup_agreements`,
    [user.id, { reference: randomUUID(), receipts: [] }]
  );
  if (!row) throw new SignupError(401, 'Sign in again.');
  return row.signup_agreements.reference;
}

export async function updateAgreements(id: string, reference: string, due: Policy[]) {
  // Each confirmed policy commits independently, so the next GET can resume after a failure.
  for (const policy of due) {
    await inTransaction(async client => {
      const { rows: [row] } = await client.query<Pick<AppUser, 'email' | 'signup_agreements'>>(
        'SELECT signup_agreements, email FROM users WHERE id = $1 FOR UPDATE NOWAIT', [id]
      );
      const proof = row?.signup_agreements;
      if (proof?.reference !== reference) throw new SignupError(409, 'Your account changed. Refresh the page.');
      const prior = proof.receipts.find(receipt => receipt.kind === policy.kind);
      if (prior && samePolicy(prior, policy)) return;
      if (prior && prior.version > policy.version) throw new SignupError(409, 'Review the new version.');
      const confirmed = await confirmPolicy(policy, policy.emailRequired ? row.email : reference, 'review');
      const receipts = proof.receipts.filter(receipt => receipt.kind !== policy.kind);
      receipts.push(confirmed);
      await client.query('UPDATE users SET signup_agreements = $2 WHERE id = $1', [id, { reference, receipts }]);
    });
  }
}
