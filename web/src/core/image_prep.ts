/**
 * An image made ready to send, in the browser, before anything is uploaded:
 * turned the right way up (a phone stores a portrait photo sideways, with a
 * tag saying so, which a model does not read), scaled so its longest side is
 * at most IMAGE_MAX_EDGE, and re-encoded, which drops the camera's metadata
 * (where the photo was taken, among it). A phone's 12-48 megapixel photo
 * comes out a few hundred kilobytes instead of being refused for its size.
 *
 * A format this browser cannot decode (HEIC outside Safari) gives null: the
 * server converts it instead (/api/images/normalize), and its JPEG comes back
 * through here.
 */
import { IMAGE_MAX_EDGE, MAX_IMAGE_BYTES } from '../../../shared/images.ts';

export interface PreparedImage { mime: string, data: string }

/** Kinds sent as they are when already small enough: they carry no camera metadata, and a GIF keeps its frames. */
const AS_IS = new Set(['image/png', 'image/webp', 'image/gif']);
const JPEG_QUALITY = 0.88;

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** The size an image of `width` x `height` is scaled to: never up, the longest side at most `edge`. */
export function fitWithin(width: number, height: number, edge = IMAGE_MAX_EDGE): { width: number, height: number } {
  const scale = Math.min(1, edge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

const encode = (canvas: HTMLCanvasElement, mime: string): Promise<Blob | null> =>
  new Promise((resolve) => canvas.toBlob(resolve, mime, JPEG_QUALITY));

/** `image` ready to send, or null when this browser cannot decode it (or it will not fit even scaled). */
export async function prepareImage(image: Blob): Promise<PreparedImage | null> {
  let bitmap: ImageBitmap;
  // 'from-image' applies the orientation tag, so the pixels are the way up the photo was taken.
  try { bitmap = await createImageBitmap(image, { imageOrientation: 'from-image' }); } catch { return null; }
  try {
    const size = fitWithin(bitmap.width, bitmap.height);
    if (size.width === bitmap.width && AS_IS.has(image.type) && image.size <= MAX_IMAGE_BYTES) {
      return { mime: image.type, data: await blobToBase64(image) };
    }
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.imageSmoothingQuality = 'high';
    const draw = (background: string | null) => {
      ctx.clearRect(0, 0, size.width, size.height);
      if (background) { ctx.fillStyle = background; ctx.fillRect(0, 0, size.width, size.height); }
      ctx.drawImage(bitmap, 0, 0, size.width, size.height);
    };
    // A PNG stays one (a screenshot's sharp text, its transparency); a photo becomes a JPEG.
    let blob: Blob | null = null;
    if (image.type === 'image/png') {
      draw(null);
      blob = await encode(canvas, 'image/png');
    }
    if (!blob || blob.size > MAX_IMAGE_BYTES) {
      // A JPEG has no transparency: what was see-through becomes white, as on a page, not black.
      draw('#fff');
      blob = await encode(canvas, 'image/jpeg');
    }
    if (!blob || blob.size > MAX_IMAGE_BYTES) return null;
    return { mime: blob.type || 'image/jpeg', data: await blobToBase64(blob) };
  } finally {
    bitmap.close();
  }
}
