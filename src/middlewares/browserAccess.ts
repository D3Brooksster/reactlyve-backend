import cors from 'cors';
import type { RequestHandler } from 'express';

// CORS limits which origins can read a response. Check the origin before
// dispatch as well, because simple cross-origin posts need no preflight.
export function browserAccess(frontend: string): RequestHandler {
  const url = new URL(frontend);
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Invalid FRONTEND_URL');
  const allowFrontend = cors({
    origin: url.origin,
    credentials: true,
    exposedHeaders: ['Retry-After'],
  });
  return (req, res, next) => {
    res.vary('Origin');
    const origin = req.get('Origin');
    if (origin === url.origin) return allowFrontend(req, res, next);

    const safe = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    const sessionCookie = req.cookies?.token || req.cookies?.pending_signup;
    if (origin !== undefined || (!safe && sessionCookie)) {
      res.status(403).json({ error: 'Invalid origin.' });
      return;
    }
    // OAuth navigations and non-browser API clients can omit Origin.
    next();
  };
}
