// One-time release branch only. The deployed application continues to use
// Render's current settings until the two services switch overlays together.
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const id = 'Reactlyve_watermark_v2';
const hash = 'f8ef3c137b45867a6b700b839cccabae3d4c2a803d5dffa4a07a3247aac42392';
const cloud = 'reactlyve-live';
const origin = 'https://res.cloudinary.com/' + cloud + '/';
const layer = 'l_' + id + ',w_0.15,fl_relative/fl_layer_apply,g_south_east,x_10,y_10';
const playback = ['f_auto,q_auto/', 'w_1280,c_limit,q_auto,f_auto/'].map(prefix => prefix + layer);
const log = message => console.log('Watermark v2: ' + message);
let step = 'preflight';

async function check(url, kind, download) {
  if (!url.startsWith(origin + kind + '/upload/') || !url.includes('/l_' + id + ',')) {
    throw Error('unexpected URL');
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(80000) });
    await response.body?.cancel();
    if ([420, 423, 503].includes(response.status)) {
      await delay(5000);
      continue;
    }
    if (response.status !== 200 || !response.headers.get('content-type')?.startsWith(kind + '/')) {
      throw { http_code: response.status };
    }
    if (download && !/^attachment/i.test(response.headers.get('content-disposition') || '')) {
      throw Error('attachment header missing');
    }
    return;
  }
  throw Error('still processing');
}

async function setup() {
  if (process.env.RENDER_SERVICE_ID !== 'srv-d0ifr4adbo4c73am5omg') {
    log('not the production API, skipping');
    return;
  }
  if (process.env.CLOUDINARY_CLOUD_NAME !== cloud) throw Error('unexpected cloud');
  const file = __dirname + '/' + id + '.png';
  const digest = data => createHash('sha256').update(data).digest('hex');
  if (digest(fs.readFileSync(file)) !== hash) throw Error('unexpected PNG');

  // Only this verification process uses the new settings. No changes to the server process.
  process.env.CLOUDINARY_OVERLAY_PUBLIC_ID = id;
  process.env.CLOUDINARY_OVERLAY_WIDTH_PERCENT = '0.15';
  const { generateDownloadUrl } = require('../dist/utils/cloudinaryUtils');
  const cld = require('cloudinary').v2;
  step = 'upload PNG without overwrite';
  const result = await cld.uploader.upload(file, {
    public_id: id, resource_type: 'image', type: 'upload', overwrite: false,
    unique_filename: false, invalidate: false
  });
  if (result.public_id !== id || result.format !== 'png') throw Error('unexpected asset');
  step = 'verify uploaded bytes';
  const delivered = await fetch(origin + 'image/upload/v' + result.version + '/' + id + '.png', {
    redirect: 'error', signal: AbortSignal.timeout(30000)
  });
  if (!delivered.ok || digest(Buffer.from(await delivered.arrayBuffer())) !== hash) {
    throw Error('asset check failed');
  }
  log('production logo verified byte for byte');

  // Only these two literal viewer transformations. Never alter account security,
  // original media, existing transformations or user-specific attachment URLs.
  for (const [index, transformation] of playback.entries()) {
    step = 'seed viewer transformation ' + index;
    const url = cld.url('samples/coffee.jpg', {
      secure: true, resource_type: 'image', type: 'upload',
      sign_url: true, transformation: [{ raw_transformation: transformation }]
    });
    await check(url, 'image', false);
    step = 'register exact viewer transformation ' + index;
    for (let retry = 0; ; retry++) {
      try {
        await cld.api.update_transformation(transformation, { allowed_for_strict: true });
        break;
      } catch (error) {
        if (retry >= 3 || error.http_code !== 404) throw error;
        await delay(3000);
      }
    }
    log(step + ' OK');
  }
  // Exercise the same signed download generator the API uses, against stock media.
  for (const [kind, name] of [['image', 'samples/coffee.jpg'], ['video', 'samples/cld-sample-video.mp4']]) {
    step = 'verify signed ' + kind + ' download';
    const url = generateDownloadUrl(origin + kind + '/upload/' + name, 'watermark-check');
    if (!url.includes('/s--') || !url.includes('fl_relative,w_0.15/')) throw Error('incorrect signed link');
    await check(url, kind, true);
    log(step + ' OK');
  }
}

setup().catch(error => {
  // Do not print exceptions, request headers, credentials, or signed links.
  const status = Number(error?.http_code);
  console.error('Watermark v2: failed at ' + step + (status ? ' HTTP ' + status : ''));
  process.exitCode = 1;
});
