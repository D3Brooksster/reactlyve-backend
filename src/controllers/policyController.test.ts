import type { Request, Response as ExpressResponse } from 'express';
import { getPolicy } from './policyController';

const article = '<h2>First section</h2>\n<p>One paragraph.</p>';
const page = '<html lang="en"><style>body{padding:6%}</style>' +
  '<header>Published by <strong>reactlyve.com</strong></header><h1>Terms of use</h1>' +
  'Version 12 · EN · Published 2026-12-26<article>' + article + '</article><footer>AcceptThis</footer></html>';
function hosted(html = page) {
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

async function request(kind: string) {
  const req = {
    params: { kind },
    query: { record: '1', item: 'private', lang: 'fr' },
    headers: { authorization: 'private', cookie: 'private', 'x-forwarded-for': 'private' },
  } as unknown as Request;
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), set: jest.fn() };
  await getPolicy(req, res as unknown as ExpressResponse);
  return res;
}

function mockUpstream() {
  return jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Unexpected policy request'));
}

afterEach(() => { jest.restoreAllMocks(); });

it('returns only the English article and publication metadata, with a bounded, shared cache', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(0);
  const upstream = mockUpstream().mockResolvedValueOnce(hosted()).mockResolvedValueOnce(
    hosted(page.replace('Version 12', 'Version 13'))
  );
  const [first, second] = await Promise.all([request('terms'), request('terms')]);
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(upstream).toHaveBeenCalledWith(
    'https://api.acceptthis.co.uk/p/3b7e89a8-3c94-4bbd-a228-fb6d2475bdfb/terms?area=*&lang=en',
    { method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: expect.any(AbortSignal) }
  );
  for (const res of [first, second]) {
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(res.json).toHaveBeenCalledWith({ kind: 'terms', version: 12, publishedAt: '2026-12-26', html: article });
  }
  clock.mockReturnValue(60_000);
  expect((await request('terms')).json).toHaveBeenCalledWith(expect.objectContaining({ version: 13 }));
});

it.each(['privacy', 'cookies', 'ai', 'subscription'])('returns 404 for unpublished %s', async kind => {
  const upstream = mockUpstream().mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect((await request(kind)).status).toHaveBeenCalledWith(404);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('rejects unsupported kinds without fetching', async () => {
  const upstream = mockUpstream();
  for (const kind of ['../terms', 'terms?record=1', '__proto__', 'marketing']) {
    expect((await request(kind)).status).toHaveBeenCalledWith(404);
  }
  expect(upstream).not.toHaveBeenCalled();
});

it('fails closed on upstream changes and retries after errors', async () => {
  const upstream = mockUpstream().mockRejectedValueOnce(new Error('Timed out'));
  const invalid = [
    hosted(page.replace('reactlyve.com', 'another.site')),
    hosted(page.replace(' · EN · ', ' · GB · EN · ')),
    hosted(page.replace(' · EN · ', ' · FR · ')),
    hosted(page.replace(article, '')),
    hosted('<html>No article</html>'),
    new Response(page),
    new Response(null, { status: 503 }),
  ];
  for (const bad of invalid) upstream.mockResolvedValueOnce(bad);
  upstream.mockResolvedValueOnce(hosted());
  for (let i = 0; i <= invalid.length; i++) {
    const res = await request('acceptable');
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ error: 'Policy temporarily unavailable.' });
  }
  expect((await request('acceptable')).json).toHaveBeenCalledWith(expect.objectContaining({ version: 12 }));
});
