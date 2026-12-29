import type { Request, Response } from 'express';
import { acceptThisSite } from '../utils/acceptThis';

// The hosted page identifies the document by its English heading.
const titles = new Map([
  ['terms', 'Terms of use'],
  ['acceptable', 'Acceptable use policy'],
  ['privacy', 'Privacy notice'],
  ['cookies', 'Cookie policy'],
  ['ai', 'AI use notice'],
  ['subscription', 'Subscription terms'],
]);
type PublishedPolicy = { kind: string; version: number; publishedAt: string; html: string };
const cache = new Map<string, { expires: number; result: Promise<PublishedPolicy | null> }>();
const cacheLimit = 64;

function requestedVersion(query: Request['query']): number | undefined | null {
  const { v, source, area, lang } = query;
  if (Object.keys(query).some(key => !['v', 'source', 'area', 'lang'].includes(key)) ||
      (area !== undefined && area !== '*') || (lang !== undefined && lang !== 'en') ||
      (source !== undefined && source !== v)) return null;
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !/^[1-9]\d*$/.test(v) || !Number.isSafeInteger(Number(v))) return null;
  return Number(v);
}

async function readPublishedPolicy(kind: string, version?: number): Promise<PublishedPolicy | null> {
  // Pin the main English edition. Never forward the caller's query, IP, cookies or credentials.
  const pin = version === undefined ? '' : `&source=${version}&v=${version}`;
  const url = `https://api.acceptthis.co.uk/p/${acceptThisSite}/${kind}?area=*&lang=en${pin}`;
  const response = await fetch(url, {
    method: 'GET',
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
    cache: 'no-store',
  });
  // AcceptThis returns 409 when the requested edition has been superseded.
  if (response.status === 404 || (version !== undefined && response.status === 409)) return null;
  if (response.status !== 200 || !/^text\/html(?:;|$)/i.test(response.headers.get('content-type') || '')) {
    throw new Error('Unexpected AcceptThis policy response');
  }

  // The optional change summary is outside the article. Return only the
  // published Markdown body as HTML inside JSON, sanitised by the reader.
  const page = await response.text();
  const match = /<strong>reactlyve\.com<\/strong><\/header><h1>([^<]+)<\/h1>Version ([1-9]\d*) · EN · Published (\d{4}-\d{2}-\d{2})(?:<section><strong>[^<]+<\/strong><p>[^<]*<\/p><small>[^<]*<\/small><\/section>)?<article>([\s\S]+?)<\/article><footer>/.exec(page);
  if (!match || !page.includes('<html lang="en">') || match[1] !== titles.get(kind) ||
      !Number.isSafeInteger(Number(match[2])) || !match[4].trim() ||
      new Date(match[3]).toISOString().slice(0, 10) !== match[3]) {
    throw new Error('Unrecognised AcceptThis policy page');
  }
  if (version !== undefined && Number(match[2]) !== version) return null;
  return { kind, version: Number(match[2]), publishedAt: match[3], html: match[4] };
}

export async function getPolicy(req: Request, res: Response): Promise<void> {
  res.set('Cache-Control', 'no-store');
  const { kind } = req.params;
  if (typeof kind !== 'string' || !titles.has(kind)) {
    res.status(404).json({ error: 'Policy not found.' });
    return;
  }

  const version = requestedVersion(req.query);
  if (version === null) {
    res.status(400).json({ error: 'Invalid policy edition.' });
    return;
  }

  // Bound the number of caller-selected versions, including in-flight requests.
  const key = version === undefined ? kind : `${kind}:${version}`;
  let entry = cache.get(key);
  if (!entry || entry.expires <= Date.now()) {
    cache.delete(key);
    if (cache.size >= cacheLimit) cache.delete(cache.keys().next().value!);
    entry = { expires: Date.now() + 60_000, result: readPublishedPolicy(kind, version) };
    cache.set(key, entry);
  }
  try {
    const policy = await entry.result;
    if (!policy) res.status(404).json({ error: 'Policy not found.' });
    else res.json(policy);
  } catch {
    if (cache.get(key) === entry) cache.delete(key);
    res.status(503).json({ error: 'Policy temporarily unavailable.' });
  }
}
