import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Request, type Response } from 'express';
import multer from 'multer';
import { query } from '../config/database.config';
import { uploadReactionVideo, recordMediaReply } from '../controllers/messageController';
import messageRoutes from './messageRoutes';

jest.mock('../config/database.config', () => ({ query: jest.fn() }));
jest.mock('../controllers/messageController', () => ({
  ...jest.requireActual('../controllers/messageController'),
  uploadReactionVideo: jest.fn(),
  recordMediaReply: jest.fn(),
}));

const id = '38929b5d-56e5-4413-8944-49e772527e7f';
const routes = [
  { field: 'video', method: 'PUT', path: '/video', handle: uploadReactionVideo },
  { field: 'media', method: 'POST', path: '/reply/media', handle: recordMediaReply },
];
let server: Server;
let url: string;

function submit(route: typeof routes[number], reaction = id, form = new FormData(), mime = 'video/webm') {
  form.append(route.field, new Blob(['recording'], { type: mime }), 'clip.webm');
  return fetch(url + reaction + route.path, { method: route.method, body: form });
}

beforeAll(async () => {
  const app = express().use('/api', messageRoutes);
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/reactions/`;
});

beforeEach(() => {
  (query as jest.Mock).mockReset().mockResolvedValue({ rows: [{}] });
  for (const { handle } of routes) {
    (handle as jest.Mock).mockReset().mockImplementation(async (req: Request, res: Response) => {
      if (!req.file) return res.sendStatus(400);
      res.json({ video: req.file.buffer.toString(), text: req.body.text });
    });
  }
});

afterEach(() => { jest.restoreAllMocks(); });
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

it.each(routes)('checks the reaction before buffering $field uploads', async route => {
  const storage = jest.spyOn(Object.getPrototypeOf(multer.memoryStorage()), '_handleFile');
  expect((await submit(route, 'bad-id')).status).toBe(400);
  expect(query).not.toHaveBeenCalled();
  (query as jest.Mock).mockResolvedValueOnce({ rows: [] });
  expect((await submit(route)).status).toBe(404);
  expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM reactions WHERE id = $1'), [id]);
  expect(storage).not.toHaveBeenCalled();
  expect(route.handle).not.toHaveBeenCalled();

  const form = new FormData();
  form.set('text', 'Thanks!');
  const response = await submit(route, id, form);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ video: 'recording', text: 'Thanks!' });
  expect(storage).toHaveBeenCalledTimes(1);
});

it('rejects excess fields, oversized fields and repeated files without leaking upload slots', async () => {
  const form = new FormData();
  form.set('text', 'x'.repeat(4097));
  expect((await submit(routes[1], id, form)).status).toBe(400);
  const fields = new FormData();
  for (let i = 0; i < 5; i++) fields.append('text', 'field');
  expect((await submit(routes[1], id, fields)).status).toBe(400);
  const files = new FormData();
  files.append('media', new Blob(['extra'], { type: 'video/mp4' }), 'other.mp4');
  expect((await submit(routes[1], id, files)).status).toBe(400);
  expect(recordMediaReply).not.toHaveBeenCalled();
  expect((await submit(routes[0], id, undefined, 'text/plain')).status).toBe(400);
  expect((await submit(routes[1])).status).toBe(200);
});

it('shares the limit across both routes until handlers finish', async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const started = routes.map(({ handle }) => new Promise<void>(resolve => {
    (handle as jest.Mock).mockImplementationOnce(async (_req: Request, res: Response) => {
      resolve();
      await pending;
      res.sendStatus(200);
    });
  }));
  const held = routes.map(route => submit(route));
  try {
    await Promise.all(started);
    const storage = jest.spyOn(Object.getPrototypeOf(multer.memoryStorage()), '_handleFile');
    const excess = await submit(routes[0]);
    expect(excess.status).toBe(429);
    expect(excess.headers.get('Retry-After')).toBe('5');
    expect(storage).not.toHaveBeenCalled();
  } finally {
    release();
    await Promise.all(held);
  }
  expect((await submit(routes[1])).status).toBe(200);
});

it('releases slots after interrupted multipart uploads', async () => {
  for (const route of routes) {
    const disconnected = new Promise<void>(resolve => {
      server.once('request', (_req, res) => res.on('close', () => resolve()));
    });
    const incoming = new Promise<void>(resolve => {
      const storage = Object.getPrototypeOf(multer.memoryStorage());
      const save = storage._handleFile;
      jest.spyOn(storage, '_handleFile').mockImplementationOnce(function(this: unknown, ...args) {
        resolve();
        return save.apply(this, args);
      });
    });
    const client = request(url + id + route.path, {
      method: route.method, headers: { 'Content-Type': 'multipart/form-data; boundary=test' },
    });
    client.on('error', () => {});
    client.write(`--test\r\nContent-Disposition: form-data; name="${route.field}"; filename="a.webm"\r\nContent-Type: video/webm\r\n\r\npartial`);
    try { await incoming; } finally { client.destroy(); }
    await disconnected;
    jest.restoreAllMocks();
    expect(route.handle).not.toHaveBeenCalled();
  }
  expect((await submit(routes[0])).status).toBe(200);
});
