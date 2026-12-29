import type { Request, RequestHandler, Response } from 'express';
import multer from 'multer';
import { query } from '../config/database.config';

const reactionIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const limits = {
  files: 1, fileSize: 50 * 1024 * 1024,
  fields: 4, fieldSize: 4096, fieldNameSize: 64, fieldNestingDepth: 0, parts: 5,
};
const upload = multer({
  storage: multer.memoryStorage(),
  limits,
  fileFilter: (_req, file, done) => {
    if (file.mimetype.startsWith('video/')) done(null, true);
    else done(new Error('Only video files are allowed'));
  },
});

// Both guest routes share this process's memory budget, including time spent
// sending a buffered file to Cloudinary. A client disconnect does not cancel that work.
const maxActive = 2;
let active = 0;

export function guestVideoUpload(
  field: 'video' | 'media',
  handle: (req: Request, res: Response) => Promise<void>,
): RequestHandler {
  const parse = upload.single(field);
  return async (req, res) => {
    const id = req.params[field === 'video' ? 'reactionId' : 'id'];
    if (typeof id !== 'string' || !reactionIdPattern.test(id)) {
      res.status(400).json({ error: 'Invalid reaction ID' });
      return;
    }
    if (!req.is('multipart/form-data')) {
      res.status(400).json({ error: 'Expected a multipart video upload' });
      return;
    }
    // Allow space for multipart headers. Parser limits also apply to chunked bodies.
    if (Number(req.get('Content-Length')) > limits.fileSize + 256 * 1024) {
      res.status(413).json({ error: 'Upload too large' });
      return;
    }

    // A reaction is created only after link checks. Keep the controller's second
    // check for races and its digest comparison for retries of the same recording.
    const { rows } = await query('SELECT 1 FROM reactions WHERE id = $1', [id]);
    if (res.destroyed || req.aborted) return;
    if (!rows.length) {
      res.status(404).json({ error: 'Reaction not found' });
      return;
    }
    if (active >= maxActive) {
      res.set('Retry-After', '5').status(429).json({ error: 'Uploads busy. Please retry.' });
      return;
    }
    active++;
    try {
      try {
        await new Promise<void>((resolve, reject) => {
          parse(req, res, error => error ? reject(error) : resolve());
        });
      } catch (error) {
        if (!res.destroyed && !req.aborted) {
          const tooLarge = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE';
          res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? 'Upload too large' : 'Invalid upload' });
        }
        return;
      }
      if (!res.destroyed && !req.aborted) await handle(req, res);
    } finally {
      delete req.file;
      active--;
    }
  };
}
