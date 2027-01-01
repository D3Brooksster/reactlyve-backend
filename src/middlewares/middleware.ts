import { Request, Response, NextFunction, CookieOptions } from 'express';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { AppUser } from '../entity/User'; // Import kept for type assertions
import { query } from '../config/database.config';
import { policyReview } from '../utils/agreements';
import { googleSessionProof } from '../utils/googleEmail';
import { clearApproval, readApproval, saveApproval, signupCookie } from '../utils/signupApproval';
// AuthenticatedRequest import removed

// Global Express Request augmentation removed, will be handled by src/types/express.d.ts

// Session-only routes let someone review policies, read their profile or delete their account.
export const requireSession = async (req: Request, res: Response, next: NextFunction):Promise<any> => {
  let token: string | undefined;
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    token = authHeader.split(' ')[1];
  } else if (req.cookies && req.cookies.token) {
    token = req.cookies.token;
  }
  if (!token) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET!);
    if (typeof payload === 'string' || !payload.id) {
      return res.status(401).json({ error: 'Invalid session' });
    }
    // Optionally fetch full user
    const { rows } = await query('SELECT * FROM users WHERE id = $1', [payload.id]);
    if (!rows.length) return res.status(401).json({ error: 'User not found' });
    req.user = rows[0] as AppUser; // Changed User to AppUser
    if (typeof payload.verifiedGoogle === 'string' && typeof payload.iat === 'number' &&
        payload.verifiedGoogle === googleSessionProof(rows[0])) {
      res.locals.googleVerifiedAt = payload.iat * 1000;
      res.locals.googleSignInAt = res.locals.googleVerifiedAt;
    } else if (typeof payload.matchedGoogle === 'string' && typeof payload.iat === 'number' &&
        payload.matchedGoogle === googleSessionProof(rows[0])) {
      res.locals.googleSignInAt = payload.iat * 1000;
    }
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
};

export const requireAuth = (req: Request, res: Response, next: NextFunction) =>
  requireSession(req, res, async () => {
    const status = await policyReview(req.user as AppUser);
    if (status === 'required') return res.status(428).json({ code: 'POLICY_REVIEW_REQUIRED' });
    if (status === 'unavailable') return res.status(503).json({ code: 'POLICY_REVIEW_UNAVAILABLE' });
    next();
  });

export const requireAdmin = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.user) {
    // This case should ideally be caught by requireAuth first,
    // but as a safeguard:
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  const user = req.user as AppUser; // Assert type
  if (user.role !== 'admin') {
    res.status(403).json({ error: 'Access denied. Admin privileges required.' });
    return;
  }
  next();
};

export const requireAdminRole = (req: Request, res: Response, next: NextFunction) => {
  if (req.user && (req.user as AppUser).role === 'admin') {
    next();
  } else {
    res.status(403).json({ error: 'Access denied. Admin role required.' });
  }
};

export const setOAuthStateCookie = (req: Request, res: Response, next: NextFunction) => {
  const state = crypto.randomBytes(16).toString('hex');
  // Each launch replaces the previous attempt. Never attach a saved decision
  // to a combined sign-in or to a different tab's Google navigation.
  res.clearCookie('pending_signup', signupCookie);
  const approved = readApproval(req, 'launch', req.query.signup);
  if (approved.length) saveApproval(res, 'oauth', state, approved);
  else clearApproval(res);
  const cookieOptions: CookieOptions = {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 10 * 60 * 1000,
  };
  if (process.env.NODE_ENV === 'production') {
    cookieOptions.secure = true;
  }
  res.cookie('oauth_state', state, cookieOptions);
  (req as any).oauthState = state;
  next();
};

export const verifyOAuthState = (req: Request, res: Response, next: NextFunction) => {
  const stateCookie = req.cookies?.oauth_state;
  const stateParam = req.query.state as string | undefined;
  if (!stateCookie || !stateParam || stateCookie !== stateParam) {
    res.status(400).json({ error: 'Invalid OAuth state' });
    return;
  }
  const cookieOptions: CookieOptions = {
    httpOnly: true,
    sameSite: 'lax',
  };
  if (process.env.NODE_ENV === 'production') {
    cookieOptions.secure = true;
  }
  res.clearCookie('oauth_state', cookieOptions);
  // Consume the launch even if the user cancels Google or Passport fails.
  clearApproval(res);
  next();
};
