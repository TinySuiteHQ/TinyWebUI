/**
 * How many tokens a model's requests may hold, as its endpoint says. OpenAI's
 * /models has no field for it, so each runtime that reports one does it its
 * own way: a field on the listing (vLLM, OpenRouter, Groq, Mistral), or an
 * endpoint of its own beside the OpenAI-compatible ones (llama.cpp, LM Studio,
 * Ollama). What it reads is the size the model is served with where a runtime
 * tells the two apart, since a request past that is cut or refused whatever
 * the model was trained on. Unknown is an answer: null, and the model's
 * `contextWindow` setting is the way to give one.
 */

import { createHash } from 'node:crypto';

export interface Endpoint { baseUrl: string; apiKey?: string }

const TTL_MS = 10 * 60_000;
/** A failure is asked again sooner: the runtime may just have been starting. */
const MISS_TTL_MS = 60_000;
const MAX_STALE_MS = 60 * 60_000;
const TIMEOUT_MS = 5000;

const whole = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null);

/**
 * The window a /models row states, by whatever name its runtime gives it.
 * llama.cpp's `meta.n_ctx_train` is left out on purpose: it is what the model
 * was trained on, not what the server was started with (see llamaCpp below).
 */
export function windowOf(row: unknown): number | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  const top = r.top_provider as Record<string, unknown> | undefined;
  return whole(r.loaded_context_length) // LM Studio: what it was loaded with
    ?? whole(r.max_model_len) // vLLM, SGLang
    ?? whole(r.context_length) // OpenRouter, Together, DeepInfra
    ?? whole(top?.context_length) // OpenRouter, when only its provider says
    ?? whole(r.context_window) // Groq
    ?? whole(r.max_context_length); // Mistral; LM Studio's ceiling when not loaded
}

type Row = Record<string, unknown>;
type Get = (url: string, init?: RequestInit) => Promise<unknown>;

function getter(ep: Endpoint, fetchImpl: typeof fetch): Get {
  return async (url, init = {}) => {
    const r = await fetchImpl(url, {
      ...init,
      headers: { ...(ep.apiKey ? { authorization: `Bearer ${ep.apiKey}` } : {}), ...(init.body ? { 'content-type': 'application/json' } : {}) },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!r.ok) throw new Error(`${r.status} from ${url}`);
    return r.json();
  };
}

/** The server's root: the runtimes' own endpoints sit beside /v1, not under it. */
const rootOf = (baseUrl: string) => baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');

/** llama.cpp's /v1/models says `owned_by: llamacpp` and carries `meta`; /props has the size it was started with. */
async function llamaCpp(get: Get, ep: Endpoint): Promise<number | null> {
  const props = await get(`${rootOf(ep.baseUrl)}/props`) as Row;
  const gen = props?.default_generation_settings as Row | undefined;
  return whole(gen?.n_ctx) ?? whole(props?.n_ctx);
}

/** LM Studio's own API says what a model is loaded with (its /v1/models says nothing). */
async function lmStudio(get: Get, ep: Endpoint, id: string): Promise<number | null> {
  return windowOf(await get(`${rootOf(ep.baseUrl)}/api/v0/models/${encodeURIComponent(id)}`));
}

/**
 * Ollama cuts a request at the size the model was loaded with, often far under
 * what it was trained for, so only a loaded model's size counts (/api/ps).
 */
async function ollama(get: Get, ep: Endpoint, id: string): Promise<number | null> {
  const ps = await get(`${rootOf(ep.baseUrl)}/api/ps`) as Row;
  const models = Array.isArray(ps?.models) ? ps.models as Row[] : [];
  const loaded = models.find((m) => m.name === id || m.model === id || m.name === `${id}:latest`);
  return whole(loaded?.context_length);
}

/** Which runtime a listing row is from, by the marks each leaves on it. */
function runtimeOf(row: Row): 'llamacpp' | 'lmstudio' | 'ollama' | null {
  if (row.owned_by === 'llamacpp' || (row.meta && typeof row.meta === 'object')) return 'llamacpp';
  if (row.owned_by === 'organization_owner') return 'lmstudio';
  if (row.owned_by === 'library' || row.owned_by === 'ollama') return 'ollama';
  return null;
}

async function detect(ep: Endpoint, model: string, fetchImpl: typeof fetch): Promise<number | null> {
  const get = getter(ep, fetchImpl);
  const list = await get(`${ep.baseUrl.replace(/\/+$/, '')}/models`) as Row;
  const rows = (Array.isArray(list?.data) ? list.data : Array.isArray(list?.models) ? list.models : []) as Row[];
  // A server with one model answers to any name (llama.cpp's single-model mode), so that one is the model.
  const row = rows.find((r) => r?.id === model || r?.name === model) ?? (rows.length === 1 && rows[0]?.owned_by === 'llamacpp' ? rows[0] : null);
  if (!row || typeof row !== 'object') return null;
  const runtime = runtimeOf(row);
  if (runtime === 'llamacpp') return await llamaCpp(get, ep).catch(() => null);
  const stated = windowOf(row);
  if (stated) return stated;
  const id = typeof row.id === 'string' ? row.id : model;
  if (runtime === 'lmstudio') return await lmStudio(get, ep, id).catch(() => null);
  if (runtime === 'ollama') return await ollama(get, ep, id).catch(() => null);
  return null;
}

const cache = new Map<string, { at: number, ttl: number, value: Promise<number | null>, known?: number | null; knownAt?: number }>();
const keyOf = (ep: Endpoint, model: string) => JSON.stringify([ep.baseUrl, createHash('sha256').update(ep.apiKey ?? '').digest('hex'), model]);
const MAX_CACHED = 100;

/**
 * The context window `model` is served with at `ep`, or null when the
 * endpoint does not say (once it has said, the last answer stands until it
 * says another). Remembered per endpoint and model for a few minutes
 * (a minute when unknown), and asked once however many callers wait on it.
 */
export function detectContextWindow(ep: Endpoint, model: string, { fetchImpl = fetch }: { fetchImpl?: typeof fetch } = {}): Promise<number | null> {
  const key = keyOf(ep, model);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.value;
  // What turns read (knownContextWindow) carries over while the answer is
  // asked again, and through a miss: a runtime busy generating can time out
  // its /props, and neither a turn nor the meter should lose the window over that.
  const entry: { at: number, ttl: number, value: Promise<number | null>, known?: number | null; knownAt?: number } = { at: Date.now(), ttl: TTL_MS, value: Promise.resolve(null), known: recent(hit), knownAt: hit?.knownAt };
  entry.value = detect(ep, model, fetchImpl).catch(() => null).then((n) => {
    if (n == null) entry.ttl = MISS_TTL_MS;
    else { entry.known = n; entry.knownAt = Date.now(); }
    return recent(entry);
  });
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
  return entry.value;
}

function recent(entry?: { known?: number | null; knownAt?: number }): number | null {
  return entry?.knownAt != null && Date.now() - entry.knownAt <= MAX_STALE_MS ? entry.known ?? null : null;
}

/**
 * What detection last found for `model` at `ep`, without asking: a turn reads
 * this, so it never waits on the endpoint or sends it a request of its own.
 * The context meter, which the page loads for every chat it opens, asks.
 */
export function knownContextWindow(ep: Endpoint, model: string): number | null {
  return recent(cache.get(keyOf(ep, model)));
}

/** For tests: forget every answer. */
export function forgetContextWindows() { cache.clear(); }
