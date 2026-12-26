import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { v2 as cloudinary } from 'cloudinary';
import { query } from '../config/database.config';
import webhookRoutes from './webhookRoutes';

jest.mock('../config/database.config', () => ({ query: jest.fn() }));
jest.mock('../utils/cloudinaryUtils', () => ({}));

const testSecret = 'unit-test-only';
const rawBody = '{ "public_id": "photos/hello-🌍", "moderation_status": "approved", "resource_type": "image" }\n';
const now = () => Math.floor(Date.now() / 1000);
const sign = (body: string, timestamp: number, algorithm = 'sha1', key = testSecret) => ({
  'X-Cld-Timestamp': String(timestamp),
  'X-Cld-Signature': createHash(algorithm).update(body + timestamp + key).digest('hex'),
});

let server: Server;
let url: string;
const post = (body: string, headers: Record<string, string>) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });

beforeAll(async () => {
  const app = express();
  app.use('/api/webhooks', webhookRoutes);
  app.use(express.json());
  await new Promise<void>(resolve => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/webhooks/cloudinary`;
});

beforeEach(() => {
  jest.replaceProperty(process, 'env', { NODE_ENV: 'test', CLOUDINARY_API_SECRET: testSecret });
  (query as jest.Mock).mockReset().mockResolvedValue({ rowCount: 1 });
  jest.spyOn(cloudinary.uploader, 'explicit').mockResolvedValue({} as never);
});

afterEach(() => { jest.restoreAllMocks(); });
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

it.each(['sha1', 'sha256'])('handles a correctly signed %s notification with the original whitespace and Unicode', async algorithm => {
  const res = await post(rawBody, sign(rawBody, now(), algorithm));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ received: true });
  expect(query).toHaveBeenCalledTimes(2);
  expect(cloudinary.uploader.explicit).toHaveBeenCalledWith('photos/hello-🌍', expect.any(Object));
});

it('rejects missing, incorrect, stale and future signatures before processing', async () => {
  for (const headers of [
    {},
    sign(rawBody.trim(), now()),
    sign(rawBody, now(), 'sha1', 'different-key'),
    sign(rawBody, now() - 7201),
    sign(rawBody, now() + 300),
    { ...sign(rawBody, now()), 'X-Cld-Timestamp': 'invalid' },
  ]) {
    expect((await post(rawBody, headers)).status).toBe(401);
  }
  expect(query).not.toHaveBeenCalled();
  expect(cloudinary.uploader.explicit).not.toHaveBeenCalled();
});

it('only accepts the dedicated webhook key when configured', async () => {
  process.env.CLOUDINARY_WEBHOOK_SECRET = 'dedicated-test-key';
  expect((await post(rawBody, sign(rawBody, now()))).status).toBe(401);
  expect(query).not.toHaveBeenCalled();
  expect((await post(rawBody, sign(rawBody, now(), 'sha256', 'dedicated-test-key'))).status).toBe(200);
});

it('fails closed when verification is unconfigured', async () => {
  delete process.env.CLOUDINARY_API_SECRET;
  expect((await post(rawBody, sign(rawBody, now()))).status).toBe(503);
  expect(query).not.toHaveBeenCalled();
});

it.each(['{', 'null', '{}'])('rejects a signed invalid payload %s', async body => {
  expect((await post(body, sign(body, now()))).status).toBe(400);
  expect(query).not.toHaveBeenCalled();
});
