jest.mock('cloudinary', () => ({ v2: { config: jest.fn(), uploader: { destroy: jest.fn() } } }));
jest.mock('dotenv', () => ({ config: jest.fn() }));
const { v2: cloudinary } = require('cloudinary');
const { deleteFromCloudinary } = require('./cloudinaryUtils');

const url = 'https://res.cloudinary.com/example/video/upload/v123/reactions/test.mp4';
const destroy = cloudinary.uploader.destroy;

it.each(['ok', 'not found'])('requests invalidation and accepts %s on retry', async result => {
  destroy.mockImplementationOnce((id, options, done) => done(null, { result }));
  await expect(deleteFromCloudinary(url)).resolves.toEqual({ result });
  expect(destroy).toHaveBeenCalledWith(
    'reactions/test', { resource_type: 'video', invalidate: true }, expect.any(Function)
  );
});

it.each([null, undefined, {}, { result: 'pending' }])('keeps unconfirmed deletion %# available to retry', async result => {
  destroy.mockImplementationOnce((id, options, done) => done(null, result));
  await expect(deleteFromCloudinary(url)).rejects.toThrow('not confirmed');
});
