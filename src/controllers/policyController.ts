import type { Request, Response } from 'express';
import { acceptThisSite } from '../utils/acceptThis';

const publicKinds = new Set(['terms', 'acceptable', 'privacy', 'cookies', 'ai', 'subscription']);
type PublishedPolicy = { kind: string; version: number; publishedAt: string; html: string };
const cache = new Map<string, { expires: number; result: Promise<PublishedPolicy | null> }>();

async function readPublishedPolicy(kind: string): Promise<PublishedPolicy | null> {
  // Pin the main English edition. Never forward the caller's query, IP, cookies or credentials.
  const url = `https://api.acceptthis.co.uk/p/${acceptThisSite}/${kind}?area=*&lang=en`;
  const response = await fetch(url, {
    method: 'GET',
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
    cache: 'no-store',
  });
  if (response.status === 404) return null;
  if (response.status !== 200 || !/^text\/html(?:;|$)/i.test(response.headers.get('content-type') || '')) {
    throw new Error('Unexpected AcceptThis policy response');
  }

  // AcceptThis serves a hosted page. Fail closed if its edition metadata or layout changes.
  // This is HTML inside JSON. The reader must sanitise it before rendering.
  const page = await response.text();
  const match = /<strong>reactlyve\.com<\/strong><\/header><h1>[^<]+<\/h1>Version ([1-9]\d*) · EN · Published (\d{4}-\d{2}-\d{2})<article>([\s\S]+?)<\/article><footer>/.exec(page);
  if (!match || !Number.isSafeInteger(Number(match[1])) || !match[3].trim()) {
    throw new Error('Unrecognised AcceptThis policy page');
  }
  return { kind, version: Number(match[1]), publishedAt: match[2], html: match[3] };
}

export async function getPolicy(req: Request, res: Response): Promise<void> {
  res.set('Cache-Control', 'no-store');
  const { kind } = req.params;
  if (typeof kind !== 'string' || !publicKinds.has(kind)) {
    res.status(404).json({ error: 'Policy not found.' });
    return;
  }

  // At most one entry per allowed kind, including in-flight requests and unpublished results.
  let entry = cache.get(kind);
  if (!entry || entry.expires <= Date.now()) {
    entry = { expires: Date.now() + 60_000, result: readPublishedPolicy(kind) };
    cache.set(kind, entry);
  }
  try {
    const policy = await entry.result;
    if (!policy) res.status(404).json({ error: 'Policy not found.' });
    else res.json(policy);
  } catch {
    if (cache.get(kind) === entry) cache.delete(kind);
    res.status(503).json({ error: 'Policy temporarily unavailable.' });
  }
}
