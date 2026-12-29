import express from 'express';
import cookieParser from 'cookie-parser';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { browserAccess } from './browserAccess';

const origin = 'https://app.example.test';
let server: Server;
let url: string;
const handler = jest.fn();

beforeAll(async () => {
  const app = express();
  app.use(cookieParser(), browserAccess(origin + '/'));
  app.use((_req, res) => { handler(); res.sendStatus(200); });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  url = 'http://127.0.0.1:' + address.port;
});
beforeEach(() => { handler.mockClear(); });
afterAll(() => { server.close(); });

it('allows the exact frontend for preflights and credentialed writes', async () => {
  const preflight = await fetch(url, {
    method: 'OPTIONS', headers: { origin, 'Access-Control-Request-Method': 'PUT' },
  });
  expect(preflight.status).toBe(204);
  const result = await fetch(url, { method: 'PUT', headers: { origin, cookie: 'token=test' } });
  for (const res of [preflight, result]) {
    expect(res.headers.get('access-control-allow-origin')).toBe(origin);
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
  }
  expect(result.headers.get('access-control-expose-headers')).toContain('Retry-After');
  expect(handler).toHaveBeenCalledTimes(1);
});

it.each(['https://other.example.test', 'https://app.example.test.invalid', 'null', 'http://app.example.test'])(
  'rejects %s before dispatch', async other => {
    for (const method of ['GET', 'OPTIONS', 'POST']) {
      const res = await fetch(url, { method, headers: { origin: other, cookie: 'token=test' } });
      expect(res.status).toBe(403);
      expect(res.headers.has('access-control-allow-origin')).toBe(false);
    }
    expect(handler).not.toHaveBeenCalled();
  }
);

it('allows navigations and non-cookie clients but rejects originless cookie writes', async () => {
  const nav = await fetch(url, { headers: { cookie: 'token=test' } });
  expect(nav.status).toBe(200);
  expect(nav.headers.has('access-control-allow-origin')).toBe(false);
  expect((await fetch(url, { method: 'POST', headers: { authorization: 'Bearer test' } })).status).toBe(200);
  for (const cookie of ['token=test', 'pending_signup=test']) {
    expect((await fetch(url, { method: 'DELETE', headers: { cookie } })).status).toBe(403);
  }
  expect(handler).toHaveBeenCalledTimes(2);
});
