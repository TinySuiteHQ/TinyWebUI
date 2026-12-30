/**
 * What a picture is, read from its own first bytes, never from what its
 * sender says: an upload, a generated image, a site icon, a backup's output.
 * The one place these signatures live.
 */

/** The raster types a page shows inline and a provider takes on the wire. Never SVG, which would be a page of this origin. */
export const RASTER_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** The most a generated image (and so an output a backup brings back) may be. */
export const GENERATED_IMAGE_MAX = 20 * 1024 * 1024;

/** What the bytes are: a raster type, an icon or an SVG; null for anything else. */
export function imageType(data: Buffer): string | null {
  const starts = (...bytes: number[]) => bytes.every((b, i) => data[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (starts(0x00, 0x00, 0x01, 0x00)) return 'image/x-icon';
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x52, 0x49, 0x46, 0x46) && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  const head = data.subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head)) return 'image/svg+xml';
  return null;
}

/** The bytes' raster type, or null when they are anything else (an SVG included). */
export function rasterType(data: Buffer): string | null {
  const type = imageType(data);
  return type && RASTER_TYPES.has(type) ? type : null;
}

/** Bound decoded dimensions before handing an image to a provider or showing its output. */
export function boundedRaster(data: Buffer, mime: string): boolean {
  const valid = (w: number, h: number) => w > 0 && h > 0 && Math.max(w,h) <= 16384 && w*h <= 64_000_000;
  if (data.length < 24 || rasterType(data) !== mime) return false;
  if (mime === 'image/png') return data.toString('latin1',12,16) === 'IHDR' && valid(data.readUInt32BE(16),data.readUInt32BE(20));
  if (mime === 'image/gif') return valid(data.readUInt16LE(6),data.readUInt16LE(8));
  if (mime === 'image/webp' && data.length >= 30) {
    switch (data.toString('latin1',12,16)) {
      case 'VP8X': return valid(1+data.readUIntLE(24,3),1+data.readUIntLE(27,3));
      case 'VP8 ': return valid(data.readUInt16LE(26)&0x3fff,data.readUInt16LE(28)&0x3fff);
      case 'VP8L': {
        const bits = data.readUInt32LE(21);
        return valid(1+(bits&0x3fff),1+((bits>>>14)&0x3fff));
      }
    }
  }
  if (mime === 'image/jpeg') {
    for (let p = 2; p+9 <= data.length && data[p] === 255;) {
      const marker = data[p+1];
      if (marker === 255) { p++; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4,0xc8,0xcc].includes(marker))
        return valid(data.readUInt16BE(p+7),data.readUInt16BE(p+5));
      if (marker === 0xda || marker === 0xd9) break;
      p += 2+data.readUInt16BE(p+2);
    }
  }
  return false;
}
