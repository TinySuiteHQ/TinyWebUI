/**
 * Makes one picture with the configured image model (config.imageGeneration).
 *
 * Two request shapes, because OpenAI-compatible endpoints disagree on where
 * images come from:
 *   'images'  POST /images/generations, the image in data[0].b64_json (or a
 *             URL to fetch), as OpenAI and most local servers do it;
 *   'chat'    POST /chat/completions with modalities ['image', 'text'], the
 *             image as a data: URL in choices[0].message.images, as
 *             OpenRouter and similar gateways do it.
 * Either way the caller gets raster bytes and their type, never a URL: an
 * output must outlive whatever link the provider handed out.
 */
import { findConnector } from '../config/models.ts';
import { streamStallMs } from '../harness/provider.ts';
import type { Config } from '../config/config.ts';

const RASTER = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_BYTES = 20 * 1024 * 1024;

export interface GeneratedImage { mime: string; data: Buffer }

/** True when an image model is configured, so generate_image is offered. */
export const imageGenerationOn = (cfg: Pick<Config, 'imageGeneration'>) => Boolean(cfg.imageGeneration?.model);

/** The endpoint images go to: the named connector's, else the top-level one. */
function endpoint(cfg: Pick<Config, 'imageGeneration' | 'connectors' | 'baseUrl' | 'apiKey'>) {
  const conn = cfg.imageGeneration.connector ? findConnector(cfg, cfg.imageGeneration.connector) : null;
  const baseUrl = String(conn ? conn.baseUrl : cfg.baseUrl).replace(/\/+$/, '');
  if (!baseUrl) throw new Error('image generation has no endpoint: set imageGeneration.connector or baseUrl');
  return { baseUrl, apiKey: conn ? conn.apiKey || '' : cfg.apiKey };
}

/** Image bytes from what a provider sniffs as: PNG, JPEG, WebP or GIF, else null. */
function sniff(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  return null;
}

function checked(buf: Buffer): GeneratedImage {
  if (buf.length > MAX_BYTES) throw new Error('the generated image is larger than 20 MB');
  const mime = sniff(buf);
  if (!mime || !RASTER.has(mime)) throw new Error('the provider did not return a PNG, JPEG, WebP or GIF image');
  return { mime, data: buf };
}

/** Bytes from a data: URL or an http(s) URL the provider returned. */
async function fromUrl(url: string, signal?: AbortSignal): Promise<GeneratedImage> {
  const data = /^data:[^;,]+;base64,(.*)$/s.exec(url);
  if (data) return checked(Buffer.from(data[1] as string, 'base64'));
  if (!/^https?:\/\//.test(url)) throw new Error('the provider returned an image link that is neither data: nor http(s)');
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`fetching the generated image failed: HTTP ${res.status}`);
  return checked(await capped(res));
}

/** A response's body, given up as soon as it passes MAX_BYTES rather than read whole first. */
async function capped(res: Response): Promise<Buffer> {
  const tooBig = () => new Error('the generated image is larger than 20 MB');
  if (Number(res.headers.get('content-length')) > MAX_BYTES) { await res.body?.cancel(); throw tooBig(); }
  if (!res.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_BYTES) { await res.body.cancel().catch(() => {}); throw tooBig(); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function post(url: string, apiKey: string, body: unknown, signal?: AbortSignal): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify(body),
    signal
  });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { /* reported below */ }
  if (!res.ok) {
    const why = parsed?.error?.message || parsed?.error || text.slice(0, 300) || res.statusText;
    throw new Error(`the image model answered HTTP ${res.status}: ${typeof why === 'string' ? why : JSON.stringify(why)}`);
  }
  if (!parsed) throw new Error('the image model did not answer with JSON');
  return parsed;
}

/**
 * One picture. Given up after streamStallMs() (as a chat request is after that
 * much silence): an image endpoint answers all at once, so its whole wait is silence.
 */
export async function generateImage(cfg: Pick<Config, 'imageGeneration' | 'connectors' | 'baseUrl' | 'apiKey'>, prompt: string,
  { size, signal }: { size?: string; signal?: AbortSignal } = {}): Promise<GeneratedImage> {
  const limit = streamStallMs();
  const timeout = AbortSignal.timeout(limit);
  try {
    return await requestImage(cfg, prompt, { size, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (err) {
    if (timeout.aborted && !signal?.aborted) throw new Error(`the image model did not answer within ${Math.round(limit / 1000)} seconds`);
    throw err;
  }
}

async function requestImage(cfg: Pick<Config, 'imageGeneration' | 'connectors' | 'baseUrl' | 'apiKey'>, prompt: string,
  { size, signal }: { size?: string; signal: AbortSignal }): Promise<GeneratedImage> {
  const { model, api } = cfg.imageGeneration;
  if (!model) throw new Error('image generation is not configured');
  const { baseUrl, apiKey } = endpoint(cfg);
  const wantSize = size || cfg.imageGeneration.size || undefined;

  if (api === 'chat') {
    const out = await post(`${baseUrl}/chat/completions`, apiKey, {
      model, modalities: ['image', 'text'], messages: [{ role: 'user', content: prompt }],
      ...(wantSize ? { image_config: { size: wantSize } } : {})
    }, signal);
    const image = out?.choices?.[0]?.message?.images?.[0];
    const url = image?.image_url?.url ?? image?.url;
    if (typeof url !== 'string') throw new Error('the model answered without an image');
    return fromUrl(url, signal);
  }

  const out = await post(`${baseUrl}/images/generations`, apiKey, {
    model, prompt, n: 1, ...(wantSize ? { size: wantSize } : {})
  }, signal);
  const first = out?.data?.[0];
  if (typeof first?.b64_json === 'string') return checked(Buffer.from(first.b64_json, 'base64'));
  if (typeof first?.url === 'string') return fromUrl(first.url, signal);
  throw new Error('the image model answered without an image');
}
