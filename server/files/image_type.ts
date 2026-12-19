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
