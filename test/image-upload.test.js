// An image on its way to the model: what it is comes from its bytes, too big
// says how big, and a turn whose image cannot go is refused with why, before
// anything is stored. The page's scaling is sized by fitWithin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUpload } from '../server/files/images.ts';
import { MAX_IMAGE_BYTES, IMAGE_MAX_EDGE } from '../shared/images.ts';
import { fitWithin } from '../web/src/core/image_prep.ts';
import { trustedServer } from './trusted-helpers.js';

// The smallest PNG there is: one transparent pixel.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const b64 = (s) => Buffer.from(s).toString('base64');

test('what an image is comes from its bytes, not the type it was sent with', async () => {
  assert.deepEqual(await normalizeUpload('image/jpeg', PNG), { mime: 'image/png', data: PNG });
  assert.deepEqual(await normalizeUpload('application/octet-stream', PNG), { mime: 'image/png', data: PNG });
  assert.deepEqual(await normalizeUpload('', PNG), { mime: 'image/png', data: PNG });
  assert.match((await normalizeUpload('image/jpeg', b64('<svg xmlns="http://www.w3.org/2000/svg"/>'))).error, /not an image that can be sent/);
  assert.match((await normalizeUpload('image/png', b64('not a picture'))).error, /not an image that can be sent/);
  assert.match((await normalizeUpload('text/plain', PNG)).error, /not an image that can be sent/);
  assert.equal((await normalizeUpload('image/png', '')).error, 'is empty');
});

test('too big says how big, and the most there may be', async () => {
  const big = Buffer.alloc(MAX_IMAGE_BYTES + 1024 * 1024, 0xff).toString('base64');
  assert.equal((await normalizeUpload('image/jpeg', big)).error, 'is 6.0 MB; an image may be at most 5.0 MB');
});

test('a damaged HEIC says so instead of failing the request', async () => {
  // An ftyp box naming HEIC, and nothing a decoder can read after it.
  const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(64)]).toString('base64');
  assert.match((await normalizeUpload('image/heic', heic)).error, /could not be decoded/);
});

test('a photo is scaled to the longest edge, never up, keeping its shape', () => {
  assert.deepEqual(fitWithin(4032, 3024), { width: IMAGE_MAX_EDGE, height: 1536 });
  assert.deepEqual(fitWithin(3024, 4032), { width: 1536, height: IMAGE_MAX_EDGE });
  assert.deepEqual(fitWithin(800, 600), { width: 800, height: 600 });
  assert.deepEqual(fitWithin(20000, 10), { width: IMAGE_MAX_EDGE, height: 1 });
});

test('a turn with an image that cannot go is refused with why, and nothing is stored', async (t) => {
  const { srv, as } = await trustedServer();
  t.after(() => srv.shutdown());
  const amy = as({ id: 'sub-amy' });
  const r = await amy('/api/chat', { method: 'POST', body: {
    chatId: 'img-chat', message: 'look', images: [{ filename: 'IMG_0001.PNG', mime: 'image/png', dataBase64: b64('not a picture') }]
  } });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /^IMG_0001\.PNG is not an image that can be sent/);
  assert.equal((await amy('/api/chats/img-chat')).status, 404);
});
