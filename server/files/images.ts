import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import heicConvert from 'heic-convert';
import decodeAvif, { init as initAvif } from '@jsquash/avif/decode.js';
import jpeg from 'jpeg-js';
import { RASTER_TYPES, rasterType } from './image_type.ts';
import { stripMetadata } from './image_metadata.ts';
import { MAX_IMAGE_BYTES, megabytes } from '../../shared/images.ts';

// Node has WebAssembly, but its types live in the DOM lib, which a server must not load.
declare const WebAssembly: { compile(bytes: Uint8Array): Promise<unknown> };

// @jsquash/avif is built for the browser and fetches its own .wasm by URL on
// init; Node's fetch can't load a file: URL, so the module is compiled and
// handed to it directly instead. Compiled once, lazily, and reused.
let avifReady: Promise<unknown> | undefined;
function ensureAvif() {
  if (!avifReady) {
    const wasmPath = fileURLToPath(import.meta.resolve('@jsquash/avif/codec/dec/avif_dec.wasm'));
    // The typings describe browser init options; handing it the compiled module works the same.
    avifReady = WebAssembly.compile(readFileSync(wasmPath)).then((mod) => initAvif(mod as Parameters<typeof initAvif>[0]));
  }
  return avifReady;
}

/** True for the raster types normalizing produces, which every OpenAI-compatible vision endpoint takes; never SVG. */
export const isWireMime = (mime: string) => RASTER_TYPES.has(mime);

/**
 * Browser-reported mime for HEIC/AVIF is unreliable -- Chrome often reports
 * an empty string for HEIC, and some pickers report generic octet-stream for
 * both. Sniffing the ISO-BMFF ftyp brand is what actually tells them apart.
 */
function sniff(buf: Buffer) {
  if (buf.length < 12 || buf.toString('ascii', 4, 8) !== 'ftyp') return null;
  const brand = buf.toString('ascii', 8, 12);
  if (['avif', 'avis'].includes(brand)) return 'avif';
  if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1'].includes(brand)) return 'heic';
  return null;
}

async function fromHeic(buf: Buffer) {
  const out = await heicConvert({ buffer: buf, format: 'JPEG', quality: 0.9 });
  return Buffer.from(out);
}

async function fromAvif(buf: Buffer) {
  await ensureAvif();
  const image = await decodeAvif(buf as unknown as ArrayBuffer);
  const out = jpeg.encode(image, 90);
  return Buffer.from(out.data);
}

/**
 * Normalizes one uploaded image to a wire-safe mime, converting HEIC/AVIF to
 * JPEG in place. What it is comes from its bytes, never the declared type:
 * a "JPEG" that is not one is not forwarded. Returns null for anything else
 * unrecognized rather than forwarding a format the provider can't decode.
 */
export async function normalizeImage(buf: Buffer, reportedMime: unknown): Promise<{ mime: string; data: Buffer } | null> {
  const raster = rasterType(buf);
  if (raster) {
    // Never forwarded with its metadata (image_metadata.ts); one that cannot be read through is not forwarded at all.
    const clean = stripMetadata(buf, raster);
    return clean && { mime: raster, data: clean };
  }
  const declared = String(reportedMime || '').toLowerCase();

  const kind = sniff(buf) || (declared === 'image/heic' || declared === 'image/heif' ? 'heic'
    : declared === 'image/avif' ? 'avif' : null);

  // Decoded to pixels and encoded afresh, so nothing of the original's metadata
  // survives; stripped all the same, so that holds whatever an encoder writes.
  const converted = kind === 'heic' ? await fromHeic(buf) : kind === 'avif' ? await fromAvif(buf) : null;
  if (!converted) return null;
  const clean = stripMetadata(converted, 'image/jpeg');
  return clean && { mime: 'image/jpeg', data: clean };
}

const UNREADABLE = 'is not an image that can be sent (JPEG, PNG, WebP, GIF, HEIC or AVIF)';

/**
 * Decodes and normalizes one uploaded image (base64 from a request body): the
 * image, or why it cannot go, worded to follow its name ("photo.heic is ...").
 */
export async function normalizeUpload(mimeRaw: unknown, dataBase64: unknown): Promise<{ mime: string; data: string; error?: undefined } | { error: string }> {
  const mime = String(mimeRaw || '');
  // Some pickers call a HEIC application/octet-stream; the bytes decide below.
  if (!mime.startsWith('image/') && mime !== '' && mime !== 'application/octet-stream') return { error: UNREADABLE };
  const buf = Buffer.from(String(dataBase64 || ''), 'base64');
  if (!buf.length) return { error: 'is empty' };
  if (buf.length > MAX_IMAGE_BYTES) return { error: `is ${megabytes(buf.length)}; an image may be at most ${megabytes(MAX_IMAGE_BYTES)}` };
  try {
    const normalized = await normalizeImage(buf, mime);
    return normalized ? { mime: normalized.mime, data: normalized.data.toString('base64') } : { error: UNREADABLE };
  } catch {
    return { error: 'could not be decoded; it may be damaged' };
  }
}
