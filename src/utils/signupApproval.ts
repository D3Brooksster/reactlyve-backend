import type { CookieOptions, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import type { Policy } from './acceptThis';

export const signupLifetime = 10 * 60 * 1000;
export const signupCookie: CookieOptions = {
  httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/api/auth',
};

// This short-lived cookie carries only the exact policies explicitly confirmed
// before Google. It cannot serve as a session, an OAuth state or a receipt.
type Stage = 'launch' | 'oauth' | 'pending';
const name = 'signup_approval';

export function clearApproval(res: Response) {
  res.clearCookie(name, signupCookie);
}

export function saveApproval(res: Response, stage: Stage, binding: string, policies: Policy[]) {
  const value = jwt.sign({ policies }, process.env.JWT_SECRET!, {
    audience: 'reactlyve-signup-' + stage, subject: binding, expiresIn: signupLifetime / 1000,
  });
  res.cookie(name, value, { ...signupCookie, maxAge: signupLifetime });
}

export function readApproval(req: Request, stage: Stage, binding: unknown): Policy[] {
  const value = req.cookies?.[name];
  if (typeof value !== 'string' || typeof binding !== 'string' || !binding) return [];
  try {
    const claims = jwt.verify(value, process.env.JWT_SECRET!, {
      algorithms: ['HS256'], audience: 'reactlyve-signup-' + stage, subject: binding,
    });
    if (typeof claims !== 'string' && Array.isArray(claims.policies)) return claims.policies;
  } catch {
    // Expired, stale tab or invalid signature. Fall back to ordinary review.
  }
  return [];
}
