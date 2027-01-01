import type { Profile } from 'passport-google-oauth20';
import { createHmac } from 'node:crypto';
import type { AppUser } from '../entity/User';

export type GoogleAuthority = 'gmail' | 'workspace';

// Bind a short-lived proof inside an existing signed session to the exact
// identity Google verified. Do not copy the address or Google ID into the JWT.
export function googleSessionProof(user: AppUser) {
  return createHmac('sha256', process.env.JWT_SECRET!)
    .update(JSON.stringify(['verified-google-email', user.id, user.google_id, user.email])).digest('hex');
}

// Passport obtains UserInfo directly from Google with the server's OAuth
// access token. Never apply this check to claims supplied by the client.
export function googleEmailAuthority(profile: Profile): GoogleAuthority | null {
  const claims = profile._json;
  const email = profile.emails?.[0];
  if (profile.provider !== 'google' || !profile.id || claims?.sub !== profile.id ||
      !email || email.verified !== true || claims.email_verified !== true ||
      typeof claims.email !== 'string' || claims.email !== email.value ||
      !/^[^@\s]+@[^@\s]+$/.test(email.value)) return null;

  // https://developers.google.com/identity/sign-in/web/backend-auth
  // A third-party email_verified claim on its own can be out of date.
  if (email.value.toLowerCase().endsWith('@gmail.com')) return 'gmail';
  const hd = claims.hd;
  if (typeof hd === 'string' && hd.length <= 253 && hd.includes('.') &&
      hd.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    return 'workspace';
  }
  return null;
}
