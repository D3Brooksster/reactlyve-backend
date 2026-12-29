import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import pool, { query } from '../config/database.config';
import type { AccountAgreements, AppUser } from '../entity/User';
import { BASE_PLANS, FIXED_RESET_DATE } from '../plans';
import { confirmPolicy, Policy, Receipt, samePolicy, signupEnabled, SignupError } from './acceptThis';
import { inTransaction } from './transaction';
import type { GoogleAuthority } from './googleEmail';
import { signupLifetime } from './signupApproval';

type Identity = { google_id: string; email: string; name: string; picture?: string };
type PendingProfile = Identity & {
  google_email_evidence?: { reference: string; authority: GoogleAuthority } | null;
  marketing_form?: unknown;
};

export const signupHash = (token: string) => createHash('sha256').update(token).digest('hex');

async function createAccount(
  db: Pick<PoolClient, 'query'>, profile: Identity, proof?: AccountAgreements
): Promise<AppUser> {
  const limits = BASE_PLANS.free;
  const { rows } = await db.query(
    `INSERT INTO users (
       google_id, email, name, picture, role, plan_id, last_login,
       max_messages_per_month, current_messages_this_month,
       max_reactions_per_month, reactions_received_this_month,
       max_reactions_per_message, last_usage_reset_date,
       moderate_images, moderate_videos, signup_agreements
     )
     VALUES ($1, $2, $3, $4, 'guest', 'free', NOW(), $5, 0, $6, 0, $7, $8, true, true, $9)
     RETURNING *`,
    [profile.google_id, profile.email, profile.name, profile.picture, limits.messages,
      limits.reactions, limits.perMessage, FIXED_RESET_DATE, proof ?? null]
  );
  return rows[0];
}

export async function googleAccount(
  profile: Identity & { authority?: GoogleAuthority | null }
): Promise<AppUser | { pendingSignup: string }> {
  const { rows } = await query(
    'UPDATE users SET last_login = NOW() WHERE google_id = $1 RETURNING *', [profile.google_id]
  );
  if (rows[0]) return rows[0];
  if (!signupEnabled()) return createAccount(pool, profile);

  const token = randomBytes(32).toString('hex');
  const reference = randomUUID();
  // Bind the evidence to this particular OAuth attempt. An older server
  // replacing the row during a rolling deploy will issue a new reference.
  const evidence = profile.authority ? { reference, authority: profile.authority } : null;
  await query(
    `INSERT INTO pending_signups (token_hash, reference, google_id, email, name, picture, expires_at, google_email_evidence)
     VALUES ($1, $2, $3, $4, $5, $6, NOW() + $7 * interval '1 millisecond', $8)
     ON CONFLICT (google_id) DO UPDATE SET token_hash = EXCLUDED.token_hash,
       reference = EXCLUDED.reference, email = EXCLUDED.email, name = EXCLUDED.name,
       google_email_evidence = EXCLUDED.google_email_evidence, marketing_form = NULL,
       picture = EXCLUDED.picture, receipts = '[]'::jsonb, expires_at = EXCLUDED.expires_at`,
    [signupHash(token), reference, profile.google_id, profile.email, profile.name, profile.picture, signupLifetime, evidence]
  );
  return { pendingSignup: token };
}

export const expiredSignup = () => new SignupError(401, 'Sign in with Google again to finish signup.');

// Serialise each bounded submission for a signup and save its receipt independently.
// A retry after a later policy fails reuses the already confirmed version.
async function recordAgreement(hash: string, reference: string, policy: Policy): Promise<Receipt> {
  return inTransaction(async client => {
    const { rows: [pending] } = await client.query<{ receipts: Receipt[]; email: string }>(
      `SELECT receipts, email FROM pending_signups
       WHERE token_hash = $1 AND reference = $2 AND expires_at > clock_timestamp() FOR UPDATE NOWAIT`,
      [hash, reference]
    );
    if (!pending) throw expiredSignup();
    const prior = pending.receipts.find(receipt => samePolicy(receipt, policy));
    if (prior) return prior;
    const receipt = await confirmPolicy(policy, policy.emailRequired ? pending.email : reference);
    await client.query(
      'UPDATE pending_signups SET receipts = receipts || $2::jsonb WHERE token_hash = $1',
      [hash, JSON.stringify([receipt])]
    );
    return receipt;
  });
}

export async function completeSignup(hash: string, reference: string, policies: Policy[]) {
  if (!policies.length) throw new SignupError(503, 'No signup policies available.');
  const receipts: Receipt[] = [];
  for (const policy of policies) receipts.push(await recordAgreement(hash, reference, policy));
  return inTransaction(async client => {
    const { rows: [profile] } = await client.query<PendingProfile>(
      `DELETE FROM pending_signups
       WHERE token_hash = $1 AND reference = $2 AND expires_at > clock_timestamp()
       RETURNING google_id, email, name, picture, google_email_evidence, marketing_form`, [hash, reference]
    );
    if (!profile) throw expiredSignup();
    const user = await createAccount(client, profile, { reference, receipts });
    const evidence = profile.google_email_evidence;
    const authoritative = evidence?.reference === reference &&
      (evidence.authority === 'gmail' || evidence.authority === 'workspace') &&
      user.google_id === profile.google_id && user.email === profile.email;
    return { user, authoritative, marketingForm: profile.marketing_form };
  });
}
