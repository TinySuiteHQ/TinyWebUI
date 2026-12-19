// Metadata never leaves with an image: each format, loaded with where it was
// taken and what took it, comes out with the picture alone, decoding the same.
import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import jpeg from 'jpeg-js';
import { stripMetadata, exifOrientation } from '../server/files/image_metadata.ts';
import { normalizeUpload } from '../server/files/images.ts';

const has = (buf, text) => buf.includes(Buffer.from(text, 'latin1'));
const segment = (marker, body) => { const h = Buffer.from([0xff, marker, 0, 0]); h.writeUInt16BE(body.length + 2, 2); return Buffer.concat([h, body]); };

/** A TIFF block: the orientation, and a GPS pointer as a phone writes one. */
function exif(orientation) {
  const t = Buffer.alloc(8 + 2 + 2 * 12 + 4);
  t.write('II', 0, 'latin1'); t.writeUInt16LE(42, 2); t.writeUInt32LE(8, 4); t.writeUInt16LE(2, 8);
  t.writeUInt16LE(0x0112, 10); t.writeUInt16LE(3, 12); t.writeUInt32LE(1, 14); t.writeUInt16LE(orientation, 18);
  t.writeUInt16LE(0x8825, 22); t.writeUInt16LE(4, 24); t.writeUInt32LE(1, 26); t.writeUInt32LE(0, 30);
  return Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t, Buffer.from('GPS 51.5007N 0.1246W Apple iPhone 15 Pro', 'latin1')]);
}

function photo() {
  const width = 16, height = 8, pixels = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) pixels.set(i % width < width / 2 ? [255, 0, 0, 255] : [0, 0, 255, 255], i * 4);
  return jpeg.encode({ width, height, data: pixels }, 90).data;
}

test('a JPEG loses EXIF, XMP, comments and what follows its end, and keeps its orientation', () => {
  const plain = photo();
  const loaded = Buffer.concat([
    plain.subarray(0, 2),
    segment(0xe1, exif(6)),
    segment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>Lightroom</x:xmpmeta>', 'latin1')),
    segment(0xe2, Buffer.from('ICC_PROFILE\0\x01\x01profile', 'latin1')),
    segment(0xe2, Buffer.from('MPF\0second picture', 'latin1')),
    segment(0xed, Buffer.from('Photoshop 3.0\0caption', 'latin1')),
    segment(0xfe, Buffer.from('taken at home', 'latin1')),
    plain.subarray(2),
    Buffer.from('ftypmp42 a motion photo video', 'latin1')
  ]);
  const clean = stripMetadata(loaded, 'image/jpeg');
  for (const gone of ['GPS', 'iPhone', 'Lightroom', 'MPF', 'Photoshop', 'taken at home', 'motion photo']) assert.ok(!has(clean, gone), gone);
  assert.ok(has(clean, 'ICC_PROFILE'), 'the colour profile stays');
  const app1 = clean.indexOf(Buffer.from([0xff, 0xe1]));
  assert.equal(exifOrientation(clean.subarray(app1 + 4 + 6)), 6, 'the orientation stays');
  assert.deepEqual(jpeg.decode(clean).data, jpeg.decode(plain).data, 'the picture is the same');
  // Upright already: no EXIF at all.
  const upright = stripMetadata(Buffer.concat([plain.subarray(0, 2), segment(0xe1, exif(1)), plain.subarray(2)]), 'image/jpeg');
  assert.ok(!has(upright, 'Exif'));
});

const chunk = (type, data) => {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])));
  return Buffer.concat([head, data, crc]);
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

test('a PNG keeps the chunks that draw it and nothing else', () => {
  const iend = PNG.length - 12;
  const loaded = Buffer.concat([
    PNG.subarray(0, 33), // signature and IHDR
    chunk('tEXt', Buffer.from('Author\0someone', 'latin1')),
    chunk('iTXt', Buffer.from('XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta/>', 'latin1')),
    chunk('eXIf', exif(1).subarray(6)),
    chunk('tIME', Buffer.from([7, 234, 12, 19, 10, 0, 0])),
    PNG.subarray(33, iend),
    PNG.subarray(iend)
  ]);
  assert.deepEqual(stripMetadata(loaded, 'image/png'), PNG);
});

test('a WebP loses its EXIF and XMP chunks and their flags', () => {
  const riffChunk = (type, data) => {
    const head = Buffer.alloc(8); head.write(type, 0, 'latin1'); head.writeUInt32LE(data.length, 4);
    return Buffer.concat([head, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  };
  const vp8x = Buffer.alloc(10); vp8x[0] = 0x08 | 0x04 | 0x10; // EXIF, XMP, alpha
  const body = Buffer.concat([riffChunk('VP8X', vp8x), riffChunk('VP8L', Buffer.from('pixels!')), riffChunk('EXIF', exif(1).subarray(6)), riffChunk('XMP ', Buffer.from('<x:xmpmeta/>'))]);
  const head = Buffer.from('RIFF\0\0\0\0WEBP', 'latin1'); head.writeUInt32LE(body.length + 4, 4);
  const clean = stripMetadata(Buffer.concat([head, body]), 'image/webp');
  assert.ok(!has(clean, 'EXIF') && !has(clean, 'xmpmeta') && !has(clean, 'GPS'));
  assert.ok(has(clean, 'pixels!'));
  assert.equal(clean[20], 0x10, 'only the alpha flag is left');
  assert.equal(clean.readUInt32LE(4), clean.length - 8, 'the RIFF size is the new one');
});

test('a GIF loses comments and metadata blocks, and keeps looping', () => {
  // A 1x1 GIF: header, screen and a two-colour table; then its blocks; then a frame and the end.
  const gif = (...blocks) => Buffer.concat([Buffer.from('47494638396101000100800000000000ffffff', 'hex'), ...blocks,
    Buffer.from('21f9040100000000' + '2c000000000100010000' + '02' + '024401' + '00' + '3b', 'hex')]);
  const loop = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('NETSCAPE2.0'), Buffer.from([3, 1, 0, 0, 0])]);
  const xmp = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('XMP DataXMP'), Buffer.from([3]), Buffer.from('abc'), Buffer.from([0])]);
  const comment = Buffer.concat([Buffer.from([0x21, 0xfe, 5]), Buffer.from('hello'), Buffer.from([0])]);
  assert.deepEqual(stripMetadata(gif(loop, xmp, comment), 'image/gif'), gif(loop));
});

test('an image that cannot be read through to its end is refused, not forwarded', async () => {
  const plain = photo();
  assert.equal(stripMetadata(plain.subarray(0, plain.length - 2), 'image/jpeg'), null);
  assert.equal(stripMetadata(PNG.subarray(0, PNG.length - 12), 'image/png'), null);
  const bad = Buffer.from(plain); bad.writeUInt16BE(0xffff, 4); // a segment longer than the file
  assert.equal(stripMetadata(bad, 'image/jpeg'), null);
  // Through the upload path: stripped on the way in.
  const tagged = Buffer.concat([plain.subarray(0, 2), segment(0xe1, exif(1)), plain.subarray(2)]);
  const up = await normalizeUpload('image/jpeg', tagged.toString('base64'));
  assert.equal(up.mime, 'image/jpeg');
  assert.ok(!has(Buffer.from(up.data, 'base64'), 'GPS'));
});

test('images stored before stripping existed are cleaned once, at startup', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { Store } = await import('../server/store/index.ts');
  const { start } = await import('../server/server.ts');
  const dbPath = join(mkdtempSync(join(tmpdir(), 'tinywebui-strip-')), 'chats.db');
  const plain = photo();
  const tagged = Buffer.concat([plain.subarray(0, 2), segment(0xe1, exif(1)), plain.subarray(2)]);
  const seed = new Store(dbPath);
  seed.chats.create({ id: 'old-chat', title: 'Old' }, null);
  seed.messages.add('old-chat', { role: 'user', content: 'look', images: [{ mime: 'image/jpeg', data: tagged.toString('base64'), filename: 'IMG_0001.JPG' }] });
  seed.close();

  const stored = () => {
    const s = new Store(dbPath);
    try { return s.messages.image(s.messages.imageLibrary(null)[0].messageId, 0, null); } finally { s.close(); }
  };
  const run = async () => (await start({ port: 0, host: '127.0.0.1', configFile: false, mcpServers: {}, dbPath,
    config: { authMode: 'local', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm' } })).shutdown();
  await run();
  const once = stored();
  assert.ok(!has(once.data, 'GPS'));
  assert.deepEqual(jpeg.decode(once.data).data, jpeg.decode(plain).data);
  // Marked as run: a second start leaves the database alone.
  const s = new Store(dbPath);
  assert.equal(s.hasRun('image-metadata-stripped'), true);
  s.close();
  await run();
  assert.deepEqual(stored().data, once.data);
});
