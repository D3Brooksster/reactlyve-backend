import { randomBytes, randomUUID } from 'node:crypto';
import { CookieOptions, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { query } from '../config/database.config';
import { Policy, publishedPolicies, publishedSubscription, Receipt, samePolicy, signupEnabled, SignupError } from '../utils/acceptThis';
import { accountReference, outstanding, updateAgreements } from '../utils/agreements';
import { completeSignup, expiredSignup, signupHash } from '../utils/signup';
import { clearApproval, readApproval, saveApproval, signupCookie, signupLifetime } from '../utils/signupApproval';
import { loadSignupForm, submitSignupConsent } from '../utils/signupConsent';
import { googleSessionProof } from '../utils/googleEmail';
import { planDetails } from '../plans';
import { AppUser } from '../entity/User'; // Changed User to AppUser

export const generateToken = (user: AppUser, verifiedGoogle = false, matchedGoogle = false):string => {
    const secret = process.env.JWT_SECRET as string;
    const expiresIn = process.env.JWT_EXPIRES_IN as string;

    if (!secret) {
        throw new Error('JWT_SECRET is not defined in environment variables.');
    }
      // Matching the returning Google account can show a preference link.
      // Only an authoritative verified address can enrol directly.
      const evidence = verifiedGoogle ? { verifiedGoogle: googleSessionProof(user) } :
        matchedGoogle ? { matchedGoogle: googleSessionProof(user) } : {};
      return jwt.sign({ id: user.id, ...evidence }, secret as jwt.Secret, {
        expiresIn: expiresIn as any,
    });

};

const cookie: CookieOptions = {
  httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production',
};

function startSession(res: Response, user: AppUser, verifiedGoogle = false, matchedGoogle = false) {
  res.clearCookie('pending_signup', signupCookie);
  clearApproval(res);
  res.cookie('token', generateToken(user, verifiedGoogle, matchedGoogle), { ...cookie, maxAge: 7 * 864e5 });
}

export const googleCallback = (req: Request, res: Response) => {
  const user = req.user as AppUser | { pendingSignup: string };
  const frontend = new URL(process.env.FRONTEND_URL!).origin;
  if ('pendingSignup' in user) {
    res.clearCookie('token', cookie);
    res.cookie('pending_signup', user.pendingSignup, { ...signupCookie, maxAge: signupLifetime });
    // Passport has verified this state. Carry forward only explicit decisions
    // from this launch and bind them to this new, single-use pending identity.
    const approved = readApproval(req, 'oauth', req.query?.state);
    if (approved.length) saveApproval(res, 'pending', signupHash(user.pendingSignup), approved);
    res.redirect(frontend + '/signup');
    return;
  }
  const info = req.authInfo as { verifiedGoogle?: boolean; matchedGoogle?: boolean } | undefined;
  startSession(res, user, info?.verifiedGoogle === true, info?.matchedGoogle === true);
  res.redirect(frontend + '/auth/success');
};

function policyRoute(handler: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (req.get('Origin') !== new URL(process.env.FRONTEND_URL!).origin) {
        throw new SignupError(403, 'Invalid origin.');
      }
      await handler(req, res);
    } catch (error) {
      if (error instanceof SignupError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      res.status(503).json({ error: 'Could not complete the policy review. Please try again.' });
    }
  };
}

function validateAgreements(req: Request, challenge: string, policies: Policy[]) {
  const { agreements } = req.body ?? {};
  if (req.method !== 'POST' || !req.is('application/json') || !Array.isArray(agreements)) {
    throw new SignupError(400, 'Provide your policy agreements.');
  }
  if (req.body.challenge !== challenge) throw new SignupError(409, 'Your account changed. Refresh the page.');
  if (agreements.length !== policies.length) throw new SignupError(400, 'Confirm each required policy.');
  for (const { kind, version, emailRequired = false } of policies) {
    const agreement = agreements.find(item => item?.kind === kind);
    if (agreement?.agreed !== true) throw new SignupError(400, 'Confirm each required policy.');
    if ('email' in agreement || 'reference' in agreement) {
      throw new SignupError(400, 'Account details are supplied by Reactlyve.');
    }
    if (agreement.version !== version || (agreement.emailRequired ?? false) !== emailRequired) {
      throw new SignupError(409, 'Policies changed. Review them again.');
    }
  }
}

export const prepareSignup = policyRoute(async (req, res) => {
  const policies = await publishedPolicies();
  if (req.method === 'GET') {
    const challenge = randomUUID();
    res.cookie('signup_challenge', challenge, { ...signupCookie, maxAge: signupLifetime });
    res.json({ challenge, policies });
    return;
  }
  const challenge = req.cookies?.signup_challenge;
  if (typeof challenge !== 'string' || !challenge) throw new SignupError(409, 'Refresh the signup form.');
  validateAgreements(req, challenge, policies);
  const attempt = randomBytes(16).toString('hex');
  res.clearCookie('signup_challenge', signupCookie);
  saveApproval(res, 'launch', attempt, policies);
  res.json({ success: true, attempt });
});

async function pendingSignup(req: Request) {
  const token = req.cookies?.pending_signup;
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw expiredSignup();
  const hash = signupHash(token);
  const { rows: [pending] } = await query(
    'SELECT reference, receipts FROM pending_signups WHERE token_hash = $1 AND expires_at > NOW()', [hash]
  );
  if (!pending) throw expiredSignup();
  return { hash, challenge: pending.reference as string, receipts: (pending.receipts ?? []) as Receipt[] };
}

export const signupPreferences = policyRoute(async (req, res) => {
  const { hash, challenge } = await pendingSignup(req);
  try {
    const form = await loadSignupForm();
    if (form) {
      // Only accept versions and purposes actually displayed for this attempt.
      const { rowCount } = await query(
        `UPDATE pending_signups SET marketing_form = $3
         WHERE token_hash = $1 AND reference = $2 AND expires_at > clock_timestamp()`,
        [hash, challenge, form]
      );
      if (rowCount === 1) {
        res.json(form);
        return;
      }
    }
  } catch {
    // No form is safer than presenting outdated or unverified choices.
  }
  res.status(204).end();
});

export const signup = policyRoute(async (req, res) => {
  const { hash, challenge, receipts } = await pendingSignup(req);
  if (req.method === 'DELETE') {
    if (req.body?.challenge !== undefined && req.body.challenge !== challenge) {
      throw new SignupError(409, 'Signup changed. Refresh the page.');
    }
    await query('DELETE FROM pending_signups WHERE token_hash = $1', [hash]);
    res.clearCookie('pending_signup', signupCookie);
    clearApproval(res);
    res.status(200).json({ success: true });
    return;
  }
  const policies = await publishedPolicies();
  const earlier = [...readApproval(req, 'pending', hash), ...receipts];
  const approved = policies.filter(policy => earlier.some(entry => samePolicy(entry, policy)));
  const due = policies.filter(policy => !approved.includes(policy));
  if (req.method === 'GET') {
    res.status(200).json({ policies: due, challenge, ...(approved.length && { approved }) });
    return;
  }
  // A retry can include the original full submission or just outstanding
  // decisions after a refresh. The final transaction always requires all receipts.
  const full = req.body?.agreements?.length === policies.length;
  if (!full && earlier.length && req.body?.agreements?.length !== due.length) {
    throw new SignupError(409, 'Policies changed. Review them again.');
  }
  validateAgreements(req, challenge, full ? policies : due);
  // The pending row can be consumed exactly once. Only the transaction that
  // committed account creation may send this opt-in, outside the transaction.
  const { user, authoritative, marketingForm } = await completeSignup(hash, challenge, policies);
  startSession(res, user);
  if (req.body.preferences !== undefined) {
    const marketing = await submitSignupConsent(user.email, authoritative, marketingForm, req.body.preferences);
    res.status(200).json({ success: true, marketing });
    return;
  }
  // Compatibility for deployed browser builds. Never use both delivery paths.
  res.status(200).json({
    success: true,
    ...(req.body.requestSignupEmail === true && { signupEmail: user.email }),
  });
});

export const agreements = policyRoute(async (req, res) => {
  const user = req.user as AppUser;
  if (!user) throw new SignupError(401, 'Sign in again.');
  const policies = signupEnabled() ? outstanding(await publishedPolicies(), user.signup_agreements) : [];
  if (req.method === 'GET') {
    const data = policies.length ? { challenge: await accountReference(user), policies } : { policies };
    res.status(200).json(data);
    return;
  }
  const challenge = user.signup_agreements?.reference;
  if (!challenge || !policies.length) throw new SignupError(409, 'Review the current policies.');
  validateAgreements(req, challenge, policies);
  await updateAgreements(user.id, challenge, policies);
  res.status(200).json({ success: true });
});

export const subscriptionAgreement = policyRoute(async (req, res) => {
  const user = req.user as AppUser;
  if (!user) throw new SignupError(401, 'Sign in again.');
  const policy = await publishedSubscription();
  if (req.method === 'GET') {
    if (outstanding([policy], user.signup_agreements).length) {
      res.status(200).json({ challenge: await accountReference(user), policies: [policy] });
      return;
    }
  } else {
    const challenge = user.signup_agreements?.reference;
    if (!challenge) throw new SignupError(409, 'Review the current Subscription Terms.');
    validateAgreements(req, challenge, [policy]);
    await updateAgreements(user.id, challenge, [policy]);
  }
  // A receipt acknowledges these terms only. Orders are agreed separately by email.
  res.status(200).json({ current: true, version: policy.version });
});

export const logout = (req: Request, res: Response) => {
  res.clearCookie('pending_signup', signupCookie);
  res.clearCookie('signup_challenge', signupCookie);
  res.clearCookie('oauth_state', cookie);
  clearApproval(res);
  res.clearCookie('token', cookie);
  res.status(200).json({ message: 'Logged out successfully' });
};

export const getCurrentUser = (req: Request, res: Response) => {
  try {
    // requireAuth middleware should ensure req.user is populated.
    // If req.user is not present here, requireAuth did not call next() or there's a middleware setup issue.
    if (!req.user) { 
      // This case should ideally be handled by requireAuth, but as a safeguard.
      res.status(401).json({ error: 'Not authenticated, user not found on request.' });
      return;
    }
    const user = req.user as AppUser; // Changed User to AppUser
    const formattedUser = {
      id: user.id,
      name: user.name,
      email: user.email,
      picture: user.picture,
      role: user.role,
      ...planDetails(user),
      blocked: user.blocked,
      googleId: user.google_id,
      createdAt: user.created_at ? new Date(user.created_at).toISOString() : null,
      updatedAt: user.updated_at ? new Date(user.updated_at).toISOString() : null,
      lastLogin: user.last_login ? new Date(user.last_login).toISOString() : null,
    };
    res.json({ user: formattedUser }); // Use formatted user
    return;
  } catch (error) {
    // It's good practice to log the error and send a generic server error response.
    console.error("Error in getCurrentUser:", error);
    res.status(500).json({ error: 'Internal server error.' });
    return;
  }
};
