import { createHmac, randomBytes } from 'node:crypto';
import type { Request } from 'express';

// Shared by both passcode checks on this single Node instance. Move these
// counters to a shared store before scaling to multiple processes.
const failures = new Map<string, { count: number; retryAt: number; expiresAt: number }>();
const key = randomBytes(32);
const idleTimeout = 15 * 60_000;
const maxEntries = 10_000;

function recordFailure(id: string, threshold: number, now: number) {
  const previous = failures.get(id);
  const count = previous && previous.expiresAt > now ? previous.count + 1 : 1;
  const wait = count < threshold ? 0 : Math.min(300, 15 * 2 ** (count - threshold));
  // Reinsert at the end so the oldest entries are first for eviction.
  failures.delete(id);
  for (const [oldest, entry] of failures) {
    if (entry.expiresAt > now && failures.size < maxEntries) break;
    failures.delete(oldest);
  }
  failures.set(id, { count, retryAt: now + wait * 1000, expiresAt: now + idleTimeout });
  return wait;
}

function limited(retryAfterSeconds: number) {
  return {
    status: 429,
    body: { error: 'Too many passcode attempts. Please try again later.', verified: false, retryAfterSeconds }
  };
}

// Run synchronously after validating the link, before exposing content or
// redeeming it. All links to one message have the same passcode.
export function checkMessagePasscode(req: Request, messageId: string, expected: string | null) {
  const invalid = { status: 403, body: { error: 'Invalid passcode', verified: false } };
  if (!expected) return invalid;

  const client = createHmac('sha256', key).update(req.ip || 'unknown').digest('hex');
  const message = 'message:' + messageId;
  const now = Date.now();
  const retryAt = Math.max(failures.get(client)?.retryAt ?? 0, failures.get(message)?.retryAt ?? 0);
  if (retryAt > now) return limited(Math.ceil((retryAt - now) / 1000));
  if (expected === req.body?.passcode) return null;

  const delay = Math.max(recordFailure(client, 5, now), recordFailure(message, 10, now));
  return delay ? limited(delay) : invalid;
}
