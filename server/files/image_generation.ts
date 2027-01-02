/**
 * Makes one picture with the configured image model (config.imageGeneration).
 *
 * Three request shapes, because OpenAI-compatible endpoints disagree on where
 * images come from:
 *   'images'  POST /images/generations, the image in data[0].b64_json (or a
 *             URL to fetch), as OpenAI and most local servers do it;
 *   'references' uses the generations endpoint with inline input_references.
 *   'chat'    POST /chat/completions with modalities ['image', 'text'], the
 *             image as a data: URL in choices[0].message.images, as
 *             OpenRouter and similar gateways do it.
 * Either way the caller gets raster bytes and their type, never a URL: an
 * output must outlive whatever link the provider handed out.
 */
import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import { BlockList } from 'node:net';
import { imageModel, optionProblem, outputOptions, type ImageOptions } from '../../shared/image_models.ts';
import { inputTokens, outputTokens, cacheReads, imageInput, imageOutput, type RawUsage } from '../../shared/usage.ts';
import { findConnector } from '../config/models.ts';
import { streamStallMs } from '../harness/provider.ts';
import { stripMetadata } from './image_metadata.ts';
import { GENERATED_IMAGE_MAX, rasterType, boundedRaster } from './image_type.ts';
import type { Config } from '../config/config.ts';

const MAX_BYTES = GENERATED_IMAGE_MAX;

export interface GeneratedImage { mime: string; data: Buffer; cost?: number; editState?: string }

/** The endpoint images go to: the named connector's, else the top-level one. */
export function endpoint(cfg: Pick<Config, 'imageGeneration' | 'connectors' | 'baseUrl' | 'apiKey'>) {
  const conn = cfg.imageGeneration.connector ? findConnector(cfg, cfg.imageGeneration.connector) : null;
  if (cfg.imageGeneration.connector && !conn) throw new Error('Image connector unavailable');
  const baseUrl = String(conn ? conn.baseUrl : cfg.baseUrl).replace(/\/+$/, '');
  if (!baseUrl) throw new Error('image generation has no endpoint: set imageGeneration.connector or baseUrl');
  return { baseUrl, apiKey: conn ? conn.apiKey || '' : cfg.apiKey };
}

function checked(buf: Buffer): GeneratedImage {
  if (buf.length > MAX_BYTES) throw new Error('the generated image is larger than 20 MB');
  const mime = rasterType(buf);
  if (!mime || !boundedRaster(buf,mime) || !stripMetadata(buf,mime)) throw new Error('the provider did not return a PNG, JPEG, WebP or GIF image');
  return { mime, data: buf };
}

/** Bytes from a data: URL or an http(s) URL the provider returned. */
async function fromUrl(url: string, base: string, signal: AbortSignal): Promise<GeneratedImage> {
  const data = /^data:[^;,]+;base64,(.*)$/s.exec(url);
  if (data) return checked(Buffer.from(data[1] as string, 'base64'));
  if (!/^https?:\/\//.test(url)) throw new Error('the provider returned an image link that is neither data: nor http(s)');
  const target = new URL(url);
  if (target.username || target.password) throw new Error('Invalid image link');
  if (target.origin !== new URL(base).origin) return download(target, signal);
  const res = await fetch(url, { signal, redirect: 'error' });
  if (!res.ok) throw new Error(`fetching the generated image failed: HTTP ${res.status}`);
  return checked(await capped(res));
}

/** A response's body, given up as soon as it passes MAX_BYTES rather than read whole first. */
async function capped(res: Response, max = MAX_BYTES): Promise<Buffer> {
  const tooBig = () => new Error('the generated image is larger than 20 MB');
  if (Number(res.headers.get('content-length')) > max) { await res.body?.cancel(); throw tooBig(); }
  if (!res.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > max) { await res.body.cancel().catch(() => {}); throw tooBig(); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function post(url: string, apiKey: string, body: unknown, signal?: AbortSignal): Promise<any> {
  const res = await fetch(url, {
    method: 'POST', redirect: 'error',
    headers: { ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }), ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: body instanceof FormData ? body : JSON.stringify(body),
    signal
  });
  const text = (await capped(res, 2 * MAX_BYTES)).toString('utf8');
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { /* reported below */ }
  if (!res.ok) {
    const message = parsed?.error?.message;
    const reason = typeof message === 'string' && /^(bad|invalid|unknown|unsupported) (model|size|format|quality)$/i.test(message) ? ': ' + message : '';
    throw new Error(`the image model answered HTTP ${res.status}${reason}`);
  }
  if (!parsed) throw new Error('the image model did not answer with JSON');
  return parsed;
}

// A provider can return an expiring CDN link. Pin the validated address to
// this socket, keep TLS hostname verification, never forward credentials.
const reserved = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0',8], ['10.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8], ['169.254.0.0',16],
  ['172.16.0.0',12], ['192.0.0.0',24], ['192.0.2.0',24], ['192.88.99.0',24], ['192.168.0.0',16],
  ['198.18.0.0',15], ['198.51.100.0',24], ['203.0.113.0',24], ['224.0.0.0',3]
] as const) reserved.addSubnet(network, bits);
async function download(target: URL, signal: AbortSignal): Promise<GeneratedImage> {
  if (target.protocol !== 'https:' || target.port) throw new Error('Unsupported image download destination');
  const { address } = await lookup(target.hostname, { family: 4 });
  if (reserved.check(address)) throw new Error('Private image download refused');
  return new Promise((resolve, reject) => {
    get(target, { signal, agent: false, family: 4, lookup: (_, __, cb) => cb(null, address, 4) }, res => {
      if (res.statusCode !== 200) { res.destroy(); reject(new Error('Image download failed')); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (b: Buffer) => {
        if ((size += b.length) > MAX_BYTES) res.destroy(new Error('Image too large'));
        else chunks.push(b);
      });
      res.on('error', reject);
      res.on('end', () => {
        try { resolve(checked(Buffer.concat(chunks))); } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

// Keep only billing counters. Responses may also contain provider state and image bytes.
export function imageUsage(raw: RawUsage | null, fallbackCost?: unknown) {
  const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  const cost = raw?.cost ?? raw?.total_cost ?? fallbackCost;
  const input = count(imageInput(raw));
  const output = count(imageOutput(raw));
  const textIn = count(raw?.input_tokens_details?.text_tokens ?? raw?.prompt_tokens_details?.text_tokens);
  const textOut = count(raw?.output_tokens_details?.text_tokens ?? raw?.completion_tokens_details?.text_tokens);
  return {
    input_tokens: count(inputTokens(raw)) ?? (input == null ? undefined : input + (textIn ?? 0)),
    output_tokens: count(outputTokens(raw)) ?? (output == null ? undefined : output + (textOut ?? 0)),
    total_tokens: count(raw?.total_tokens),
    image_input_tokens: input, image_output_tokens: output, cached_tokens: count(cacheReads(raw)),
    cost: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined
  };
}

type ImageConfig = Pick<Config, 'imageGeneration' | 'connectors' | 'baseUrl' | 'apiKey'>;
interface RequestOptions extends ImageOptions {
  onUsage?: (usage: ReturnType<typeof imageUsage>) => void;
  signal?: AbortSignal;
  references?: GeneratedImage[];
  id?: string | null;
  editState?: string;
}

export async function generateImage(cfg: ImageConfig, prompt: string, opts: RequestOptions = {}): Promise<GeneratedImage> {
  const limit = streamStallMs();
  const timeout = AbortSignal.timeout(limit);
  const { signal, id, editState, onUsage, references = [], ...overrides } = opts;
  const entry = imageModel(cfg.imageGeneration, id);
  if (!entry) throw new Error('image generation is not configured');
  const options = outputOptions(entry,overrides);
  const error = optionProblem(entry, options, !cfg.imageGeneration.models);
  if (error) throw new Error(error);
  if (references.length ? references.length > (entry.maxReferences ?? 0) : entry.generate === false) throw new Error('Unsupported image operation');
  if (references.some(r => !boundedRaster(r.data,r.mime)) || references.reduce((n,r) => n+r.data.length,0) > MAX_BYTES)
    throw new Error('Invalid image dimensions or source size');
  const { baseUrl, apiKey } = endpoint({ ...cfg, imageGeneration: { connector: entry.connector } });
  const ac = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const { model } = entry;
  const settings = {
    ...(options.aspectRatio && { aspect_ratio: options.aspectRatio }),
    ...(options.resolution && (entry.api === 'chat' ? { image_size: options.resolution } : { resolution: options.resolution })),
    ...(options.size && { size: options.size }), ...(options.quality && { quality: options.quality }),
    ...(options.format && { output_format: options.format }), ...(options.transparent && { background: 'transparent' }) };
  try {
    let result, image;
    const inputs = () => references.map(r => ({
        type: 'image_url', image_url: { url: 'data:' + r.mime + ';base64,' + r.data.toString('base64') }
      }));
    if (entry.api === 'references') {
      result = await post(baseUrl + '/images/generations', apiKey, {
        model, prompt, ...settings, response_format: 'b64_json',
        ...(references.length && { input_references: inputs() }),
        ...(editState && { image_edit_details: JSON.parse(editState) })
      }, ac);
      image = result.data?.[0];
    } else if (entry.api === 'chat') {
      const content = references.length ? [{ type: 'text', text: prompt }, ...inputs()] : prompt;
      result = await post(baseUrl + '/chat/completions', apiKey, {
        model, modalities: ['image', 'text'], messages: [{ role: 'user', content }],
        ...(Object.keys(settings).length && { image_config: settings })
      }, ac);
      const part = result.choices?.[0]?.message?.images?.[0];
      image = { url: part?.image_url?.url ?? part?.url };
    } else {
      const body = { model, prompt, n: 1, ...settings };
      if (references.length) {
        const form = new FormData();
        if (editState) form.set('encrypted_edit_state',editState);
        for (const [key,value] of Object.entries(body)) form.set(key, String(value));
        for (const [i,r] of references.entries()) form.append(references.length === 1 ? 'image' : 'image[]',
          new Blob([new Uint8Array(r.data)], { type: r.mime }), 'source-' + i + '.' + r.mime.slice(6));
        result = await post(baseUrl + '/images/edits', apiKey, form, ac);
      } else result = await post(baseUrl + '/images/generations', apiKey, body, ac);
      image = result.data?.[0];
    }
    // A provider can bill the request even if decoding or downloading the result fails.
    const usage = imageUsage(result.usage, result.cost);
    onUsage?.(usage);
    const out = typeof image?.b64_json === 'string' ? checked(Buffer.from(image.b64_json, 'base64'))
      : typeof image?.url === 'string' ? await fromUrl(image.url, baseUrl, ac) : null;
    if (!out) throw new Error('the image model answered without an image');
    const state = entry.api === 'references' && Array.isArray(image.image_edit_details) && image.image_edit_details.length === 1
      ? JSON.stringify(image.image_edit_details) : entry.api === 'images' ? image.encrypted_edit_state : undefined;
    if (typeof state === 'string' && state.length <= 256 * 1024) out.editState = state;
    if (usage.cost != null) out.cost = usage.cost;
    ac.throwIfAborted();
    return out;
  } catch (err) {
    if (timeout.aborted && !signal?.aborted) throw new Error(`the image model did not answer within ${Math.round(limit / 1000)} seconds`);
    throw err;
  }
}
