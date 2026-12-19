/**
 * Metadata out of an uploaded image, so what a person attaches reaches the
 * model (and the store) as a picture and nothing more: no place it was taken,
 * no camera, no times, no editing software's notes. Always on: the page
 * already re-encodes photos (web/src/core/image_prep.ts), and this holds for
 * whatever it sends as it is and for any client that posts here directly.
 *
 * The container is rewritten, never the pixels: segments and chunks that only
 * describe the image are dropped, the ones needed to draw it are kept. What
 * cannot be walked to its end is refused (null), so nothing goes through unread.
 *
 *   JPEG  drops APP1 (EXIF, XMP), APP3-13, APP15, comments and anything after
 *         the image's end (a motion photo's video); keeps JFIF, an ICC colour
 *         profile and Adobe's colour transform, and of EXIF only the
 *         orientation, so a portrait photo still shows upright
 *   PNG   keeps the chunks that draw it (a list), so text, eXIf and times go
 *   WebP  drops its EXIF and XMP chunks and their flags
 *   GIF   drops comments and application blocks other than looping
 */

/** The image without its metadata, or null when its structure does not hold together. */
export function stripMetadata(data: Buffer, mime: string): Buffer | null {
  try {
    if (mime === 'image/jpeg') return stripJpeg(data);
    if (mime === 'image/png') return stripPng(data);
    if (mime === 'image/webp') return stripWebp(data);
    if (mime === 'image/gif') return stripGif(data);
  } catch { /* a length that runs off the end: refused below */ }
  return null;
}

/* ---------- JPEG ---------- */

const SOS = 0xda;
const EOI = 0xd9;
const END_OF_IMAGE = Buffer.from([0xff, EOI]);
const APP0 = 0xe0;
const APP1 = 0xe1;
const APP2 = 0xe2;
const APP14 = 0xee;
const APP15 = 0xef;
const COM = 0xfe;
/** Markers that stand alone, without a length: RST0-7, TEM. */
const standalone = (m: number) => (m >= 0xd0 && m <= 0xd7) || m === 0x01;

const startsWith = (seg: Buffer, text: string) => seg.subarray(0, text.length).toString('latin1') === text;

function stripJpeg(data: Buffer): Buffer | null {
  if (data[0] !== 0xff || data[1] !== 0xd8) return null;
  const out: Buffer[] = [data.subarray(0, 2)];
  let at = 2;
  while (at < data.length) {
    if (data[at] !== 0xff) return null;
    while (data[at] === 0xff) at++; // fill bytes
    const marker = data[at++]!;
    if (marker === EOI) { out.push(Buffer.from([0xff, EOI])); return Buffer.concat(out); }
    if (standalone(marker)) { out.push(Buffer.from([0xff, marker])); continue; }
    if (at + 2 > data.length) return null;
    const length = data.readUInt16BE(at);
    if (length < 2 || at + length > data.length) return null;
    const body = data.subarray(at + 2, at + length);
    const whole = data.subarray(at - 2, at + length);
    at += length;
    // The scan: from here to the end-of-image marker is image data (and, in a
    // progressive JPEG, the tables between its scans), kept as it is. Within
    // it 0xFF is only ever followed by 0x00 or a restart marker, so the first
    // FF D9 is the end. Whatever a phone appends after it (a motion photo's
    // video, a second picture) goes.
    if (marker === SOS) {
      const eoi = data.indexOf(END_OF_IMAGE, at);
      if (eoi === -1) return null;
      out.push(whole, data.subarray(at, eoi + 2));
      return Buffer.concat(out);
    }
    if (marker === APP1) {
      if (startsWith(body, 'Exif\0\0')) {
        const orientation = exifOrientation(body.subarray(6));
        if (orientation && orientation !== 1) out.push(orientationApp1(orientation));
      }
      continue;
    }
    if (marker === COM) continue;
    if (marker >= APP0 && marker <= APP15) {
      const keep = (marker === APP0 && (startsWith(body, 'JFIF\0') || startsWith(body, 'JFXX\0')))
        || (marker === APP2 && startsWith(body, 'ICC_PROFILE\0'))
        || (marker === APP14 && startsWith(body, 'Adobe'));
      if (keep) out.push(whole);
      continue;
    }
    out.push(whole); // tables, frame header: what draws it
  }
  return null; // no scan, no end: not a whole JPEG
}

/** The orientation tag (0x0112) of a TIFF block (EXIF without its header), or null. */
export function exifOrientation(tiff: Buffer): number | null {
  if (tiff.length < 8) return null;
  const order = tiff.subarray(0, 2).toString('latin1');
  if (order !== 'II' && order !== 'MM') return null;
  const le = order === 'II';
  const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  if (u16(2) !== 42) return null;
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return null;
  const count = u16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > tiff.length) return null;
    if (u16(entry) === 0x0112 && u16(entry + 2) === 3) {
      const value = u16(entry + 8);
      return value >= 1 && value <= 8 ? value : null;
    }
  }
  return null;
}

/** An APP1 segment holding an EXIF block with the orientation and nothing else. */
function orientationApp1(orientation: number): Buffer {
  const tiff = Buffer.from([
    0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8,       // big-endian TIFF, IFD0 at 8
    0, 1,                                     // one entry
    0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, // Orientation, SHORT, 1
    0, 0, 0, 0                                // no next IFD
  ]);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const head = Buffer.from([0xff, APP1, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
}

/* ---------- PNG ---------- */

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// What draws it: the image, its palette and transparency, its colour space, and APNG's frames.
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP', 'mDCV', 'cLLI', 'bKGD', 'pHYs', 'acTL', 'fcTL', 'fdAT']);

function stripPng(data: Buffer): Buffer | null {
  if (!data.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  const out: Buffer[] = [PNG_SIGNATURE];
  let at = 8;
  while (at + 12 <= data.length) {
    const length = data.readUInt32BE(at);
    const end = at + 12 + length;
    if (end > data.length) return null;
    const type = data.subarray(at + 4, at + 8).toString('latin1');
    if (PNG_KEEP.has(type)) out.push(data.subarray(at, end));
    at = end;
    if (type === 'IEND') return Buffer.concat(out);
  }
  return null;
}

/* ---------- WebP ---------- */

const VP8X_EXIF = 0x08;
const VP8X_XMP = 0x04;

function stripWebp(data: Buffer): Buffer | null {
  if (data.subarray(0, 4).toString('latin1') !== 'RIFF' || data.subarray(8, 12).toString('latin1') !== 'WEBP') return null;
  const end = Math.min(data.length, 8 + data.readUInt32LE(4));
  const out: Buffer[] = [];
  let at = 12;
  while (at + 8 <= end) {
    const type = data.subarray(at, at + 4).toString('latin1');
    const size = data.readUInt32LE(at + 4);
    const next = at + 8 + size + (size % 2);
    if (at + 8 + size > end) return null;
    if (type === 'VP8X') {
      const chunk = Buffer.from(data.subarray(at, Math.min(next, end)));
      chunk[8] = chunk[8]! & ~(VP8X_EXIF | VP8X_XMP);
      out.push(chunk);
    } else if (type !== 'EXIF' && type !== 'XMP ') {
      out.push(data.subarray(at, Math.min(next, end)));
    }
    at = next;
  }
  if (!out.length) return null;
  const body = Buffer.concat(out);
  const head = Buffer.from('RIFF\0\0\0\0WEBP', 'latin1');
  head.writeUInt32LE(body.length + 4, 4);
  return Buffer.concat([head, body]);
}

/* ---------- GIF ---------- */

/** Application blocks that change how it plays (looping), kept; any other (XMP among them) goes. */
const GIF_KEEP_APPS = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0']);

function stripGif(data: Buffer): Buffer | null {
  const sig = data.subarray(0, 6).toString('latin1');
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null;
  const flags = data[10]!;
  let at = 13 + (flags & 0x80 ? 3 * 2 ** ((flags & 0x07) + 1) : 0);
  if (at > data.length) return null;
  const out: Buffer[] = [data.subarray(0, at)];
  /** Past a run of sub-blocks, ending at its zero-length terminator. */
  const skipSubBlocks = (from: number) => {
    let p = from;
    while (p < data.length && data[p] !== 0) p += data[p]! + 1;
    if (p >= data.length) throw new RangeError('sub-blocks run off the end');
    return p + 1;
  };
  while (at < data.length) {
    const block = data[at]!;
    if (block === 0x3b) { out.push(Buffer.from([0x3b])); return Buffer.concat(out); }
    if (block === 0x2c) {
      const packed = data[at + 9]!;
      const tableEnd = at + 10 + (packed & 0x80 ? 3 * 2 ** ((packed & 0x07) + 1) : 0);
      const end = skipSubBlocks(tableEnd + 1); // LZW minimum code size, then the data
      out.push(data.subarray(at, end));
      at = end;
    } else if (block === 0x21) {
      const label = data[at + 1]!;
      const end = skipSubBlocks(at + 2);
      const app = label === 0xff ? data.subarray(at + 3, at + 14).toString('latin1') : '';
      if (label !== 0xfe && (label !== 0xff || GIF_KEEP_APPS.has(app))) out.push(data.subarray(at, end));
      at = end;
    } else {
      return null;
    }
  }
  return null;
}
