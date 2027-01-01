/* The provider side of a turn: request shape, prompt caching, retries and the SSE stream. */
import { EVENT, type RetryInfo } from '../../shared/events.ts';
import { levelWord } from '../../shared/settings.ts';
import type {
  CacheDirective, CacheMode, ChatMessage, Chunk, Emit, ProviderConfig, ReasoningReplay, RequestBody, RequestPlan,
  ThinkingLevel, ThinkingSend, WireMessage
} from './types.ts';

/**
 * Caching has two layers, and only the first one is universal.
 *
 * Layer 1 -- the stable prefix -- is what `canonical`, append-only history and
 * frozen compaction below give every backend for free. llama.cpp, Ollama,
 * vLLM, LM Studio, DeepSeek, Gemini and OpenAI all cache on an exact prefix
 * match with no request field involved, so keeping the front of the request
 * byte-identical is where most of the saving comes from on most setups.
 *
 * Layer 2 -- explicit markers -- exists because a handful of gateways bill
 * cache writes separately and want to be told where to write. That is a
 * per-gateway wire dialect, not a fact about the model, so it lives in one
 * table here and is off unless we have a reason to believe it is understood.
 * An endpoint we do not recognise (which is every local runtime) gets layer 1
 * only: markers there are pure downside -- array content is the part strict
 * OpenAI-compatible servers reject, and they buy nothing on a backend that
 * already caches the prefix automatically.
 *
 * `cacheMode` in the config overrides the guess, so a new model or a gateway
 * we have never heard of is a config line, not a patch to this file.
 *
 *   'auto'     pick per the table below (default)
 *   'implicit' layer 1 only -- stable prefix, no marker fields
 *   'explicit' Anthropic-style cache_control breakpoints in message content
 *   'rolling'  OpenRouter top-level automatic cache_control
 *   'off'      no cache shaping at all
 */
export function isOpenRouter(cfg: Pick<ProviderConfig, 'baseUrl'>): boolean {
  return /^https?:\/\/(?:[^/]+\.)?openrouter\.ai(?::\d+)?(?:\/|$)/i.test(cfg.baseUrl || '');
}

/** Loopback and LAN endpoints: a local runtime, whatever model it is serving. */
function isLocal(cfg: ProviderConfig) {
  let host = '';
  try { host = new URL(cfg.baseUrl || '').hostname.toLowerCase(); } catch { return false; }
  return host === 'localhost' || host === '::1' || host === 'host.docker.internal'
    || host.endsWith('.local') || /^127\./.test(host)
    || /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host);
}

function isClaude(model: string | undefined) {
  return /claude|anthropic/i.test(model || '');
}

/**
 * Model families that bill cache writes and therefore want an explicit marker.
 * Matched at the family level on purpose: pinning exact model ids means every
 * new release needs a code change, and a marker on a sibling that does not
 * need one is ignored rather than fatal.
 *
 * Deliberately Anthropic-only. A marker is not free on everyone else: it turns
 * a message's content from a string into an array, and the rolling breakpoint
 * moves off that message next round, turning it back. Anthropic tolerates that
 * because cache_control only picks where to WRITE and its prefix matching
 * ignores the field -- but a gateway that prefix-matches the serialised request
 * sees a byte change in the middle of the prefix and misses everything after
 * it. DeepSeek, Qwen and Gemini all cache the prefix automatically, so layer 1
 * already gets the saving and the marker is pure downside.
 */
const NATIVE_ANTHROPIC = /claude|anthropic|amazon\.nova|nova-(?:lite|micro|pro|premier)/i;

/** Resolves config + endpoint + model to exactly one of the modes above. */
export function cacheMode(cfg: ProviderConfig): Exclude<CacheMode, 'auto'> {
  const asked = cfg.cacheMode || 'auto';
  if (cfg.cache === false) return 'off';
  if (asked !== 'auto') return asked;

  // A pinned provider route means the caller has taken routing into their own
  // hands; automatic mode would quietly narrow it, so fall back to markers.
  // Only routing counts: policy fields like zdr or data_collection narrow the
  // pool without choosing an upstream, so they leave automatic mode alone.
  const route = cfg.extraBody?.provider || {};
  const pinned = Boolean(route.order?.length || route.only?.length);

  if (isOpenRouter(cfg)) {
    if (isClaude(cfg.model) && !pinned) return 'rolling';
    return NATIVE_ANTHROPIC.test(cfg.model || '') ? 'explicit' : 'implicit';
  }
  // Local runtimes cache the prefix themselves and are the strictest about
  // request shape. Never shape their wire.
  if (isLocal(cfg)) return 'implicit';
  // A direct Anthropic-compatible endpoint is the one remaining case worth
  // marking; anything else we have not identified gets the safe path.
  return NATIVE_ANTHROPIC.test(cfg.model || '') ? 'explicit' : 'implicit';
}

function cacheDirective(cfg: ProviderConfig): CacheDirective {
  const directive: CacheDirective = { type: 'ephemeral' };
  if (isClaude(cfg.model) && cfg.cacheTtl === '1h') directive.ttl = '1h';
  return directive;
}

const REPLAY = { OMIT: 'omit', CONTENT: 'reasoning_content', DETAILS: 'reasoning_details' } as const;

/**
 * Which reasoning a past assistant turn sends back. Structured reasoning goes
 * back wherever the gateway normalises it, not only where cache markers are on:
 * without it a model on a multi-round tool turn loses its plan between rounds,
 * and some (Gemini's thought signatures, Anthropic) reject the follow-up
 * outright. OpenRouter passes it to the upstream that produced it. Direct
 * DeepSeek wants its own plain `reasoning_content` on tool-call turns instead,
 * and rejects `reasoning_details`. Anything else is billed for reasoning it
 * ignores, so it gets none. `reasoningReplay` overrides this for a gateway the
 * table does not know.
 */
export function reasoningReplay(cfg: ProviderConfig): Exclude<ReasoningReplay, 'auto'> {
  if (cfg.reasoningReplay && cfg.reasoningReplay !== 'auto') return cfg.reasoningReplay;
  if (isOpenRouter(cfg) || cacheMode(cfg) === 'explicit') return REPLAY.DETAILS;
  let host = '';
  try { host = new URL(cfg.baseUrl || '').hostname.toLowerCase(); } catch { /* no endpoint set */ }
  return host === 'api.deepseek.com' ? REPLAY.CONTENT : REPLAY.OMIT;
}

// Token budgets for an endpoint that takes a budget rather than a level.
// minimal is Anthropic's smallest budget; max leaves room under a 64k output limit.
const THINKING_BUDGET = { minimal: 1024, low: 2048, medium: 8192, high: 24576, xhigh: 32768, max: 49152 } as const;
// Room left for the answer itself when a budget forces max_tokens up.
const ANSWER_ROOM = 8192;

/**
 * Which request field carries a thinking level. There is no common one:
 * OpenRouter nests it under `reasoning`, Anthropic's OpenAI-compatible endpoint
 * ignores `reasoning_effort` and wants a token budget, and Qwen-style chat
 * templates on local servers can only switch thinking on or off. Everything
 * else that takes a level (OpenAI, Gemini, Ollama, vLLM, xAI) reads
 * `reasoning_effort`. A model's `thinking.send` overrides the guess.
 */
export function thinkingStyle(cfg: ProviderConfig): Exclude<ThinkingSend, 'auto'> {
  if (cfg.thinkingSend && cfg.thinkingSend !== 'auto') return cfg.thinkingSend;
  if (isOpenRouter(cfg)) return 'openrouter';
  let host = '';
  try { host = new URL(cfg.baseUrl || '').hostname.toLowerCase(); } catch { /* no endpoint set */ }
  return host === 'api.anthropic.com' ? 'anthropic' : 'effort';
}

function applyThinking(body: RequestBody, cfg: ProviderConfig, level: ThinkingLevel) {
  const merged = (key: string) => (body[key] && typeof body[key] === 'object' ? body[key] as Record<string, unknown> : {});
  // The model's own word for the level when it names one, sent as is; else the level's name.
  const effort = cfg.thinkingValue || levelWord(level);
  switch (thinkingStyle(cfg)) {
    case 'openrouter':
      // Merged, so reasoning settings in extraBody (exclude, say) survive.
      body.reasoning = { ...merged('reasoning'), effort };
      return;
    case 'anthropic': {
      if (level === 'off') { body.thinking = { type: 'disabled' }; return; }
      const budget = THINKING_BUDGET[level];
      body.thinking = { type: 'enabled', budget_tokens: budget };
      // The budget has to fit under max_tokens, with room left to answer.
      if (!(typeof body.max_tokens === 'number' && body.max_tokens > budget)) body.max_tokens = budget + ANSWER_ROOM;
      return;
    }
    case 'switch':
      body.chat_template_kwargs = { ...merged('chat_template_kwargs'), enable_thinking: level !== 'off' };
      return;
    default:
      body.reasoning_effort = effort;
  }
}

/**
 * Prompt-cache shaping: one fixed key order for every message on the wire.
 *
 * Every provider caches on an exact prefix match, so the real work is keeping
 * the front of the request byte-identical between turns -- one system message
 * built the same way, tools in a stable order, history only ever appended to.
 * That alone is what buys the saving on the majority of models.
 *
 * Which is why this function exists rather than passing messages through: a
 * message must serialise the same whether it was appended a moment ago or
 * rebuilt from the database next turn, and JSON.stringify follows insertion
 * order. Without one canonical shape the two paths emit different bytes for
 * identical content and the whole prefix misses. Which reasoning goes back
 * is the provider's contract, see reasoningReplay.
 */
function canonical(m: ChatMessage, replay: ReasoningReplay): WireMessage {
  const out = { role: m.role } as WireMessage;
  // A tool-only assistant turn stores content as null, but some gateways (seen
  // on DeepInfra via OpenRouter) reject a null text part outright and want an
  // empty string instead. Only assistant+tool_calls hits this; every other
  // role still sends null through unchanged.
  out.content = (m.content == null && m.role === 'assistant' && m.tool_calls) ? '' : (m.content ?? null);
  if (m.tool_calls) out.tool_calls = m.tool_calls;
  if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
  if (replay === REPLAY.DETAILS && m.reasoning_details) out.reasoning_details = m.reasoning_details;
  // Only a tool-call turn: DeepSeek needs its reasoning to continue the turn
  // it belongs to and has no use for it on a finished answer.
  if (replay === REPLAY.CONTENT && m.role === 'assistant' && m.tool_calls && m.reasoning) {
    out.reasoning_content = m.reasoning;
  }
  return out;
}

/**
 * Marks a cache breakpoint on the newest text-bearing turn at or before `from`.
 * Only user/assistant text can carry it: an assistant message that is purely
 * tool_calls has null content, and tool results are left alone because not
 * every OpenAI-compatible gateway accepts array content there.
 */
function markBreakpoint(messages: WireMessage[], from: number, directive: CacheDirective) {
  for (let i = Math.min(from, messages.length - 1); i > 0; i--) {
    const m = messages[i];
    if (typeof m.content !== 'string' || !m.content) continue;
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    messages[i] = {
      ...m,
      content: [{ type: 'text', text: m.content, cache_control: { ...directive } }]
    };
    return i;
  }
  return -1;
}

export function buildMessages(cfg: ProviderConfig, history: ChatMessage[], epochIndex = -1): WireMessage[] {
  // Only 'explicit' shapes message content. 'rolling' is the strategy by
  // itself and must not be stacked with markers; 'implicit' and 'off' send
  // plain strings, which is what every strict OpenAI-compatible server wants.
  const bp = cacheMode(cfg) === 'explicit';
  const directive = cacheDirective(cfg);
  const system: WireMessage = {
    role: 'system',
    content: bp
      ? [{ type: 'text', text: cfg.systemPrompt, cache_control: { ...directive } }]
      : cfg.systemPrompt
  };

  // Kept for the whole history, not just the current turn: stripping it once a
  // turn is over would rewrite those bytes and miss the cache on the next turn.
  const replay = reasoningReplay(cfg);
  const messages = [system, ...history.map((m) => canonical(m, replay))];
  if (bp) {
    // Rolling breakpoint at the END of what we are sending, not behind it. Each
    // tool round appends an assistant turn and its results, and marking the
    // newest text message writes all of that to the cache so the next round
    // reads it back instead of re-paying for it. Anthropic uses cache_control
    // only to decide where to WRITE -- prefix matching ignores it -- so moving
    // the marker forward each round does not invalidate what is already cached.
    const rolling = markBreakpoint(messages, messages.length - 1, directive);
    // Second, pinned breakpoint on the frozen compacted prefix. The rolling one
    // moves every round and its entry expires; this one sits on a span that can
    // no longer change, so the expensive part of the conversation stays cached
    // for as long as the epoch lasts. Skipped when it would land on the same
    // message the rolling marker already claimed.
    if (epochIndex >= 0) {
      const at = epochIndex + 1; // +1 for the system message at index 0
      if (at < rolling || rolling === -1) markBreakpoint(messages, at, directive);
    }
  }
  return messages;
}

// Optional knobs, in the order we give them up. Gateways vary in what they
// accept, and none of these is worth failing a whole turn over: caching is an
// optimisation, tool_choice has a prompt-level fallback, and usage is cosmetic.
const OPTIONAL = [
  { probe: /cache_control|ephemeral/i, drop: 'cache' },
  { probe: /tool_choice/i, drop: 'tool_choice' },
  { probe: /stream_options|include_usage/i, drop: 'stream_options' },
  // A model that cannot think (or not at that level) still answers; it just
  // does so at its own default. `\breasoning\b` leaves reasoning_details,
  // which is about replayed history, to its own handling.
  { probe: /reasoning_effort|\breasoning\b|thinking|budget_tokens|chat_template_kwargs/i, drop: 'thinking' }
];

/** What the picture tail says it is. A constant, like every byte the model is sent twice. */
export const PICTURE_TAIL_TEXT = 'What the last tool calls showed: a page as it looks now, or a picture just made. Not a message from the user.';

/**
 * The newest pictures tools made this run, as one message after all the rest,
 * or null when there are none to send. They are never part of the history:
 * each request carries only the current ones, at its very end, behind the
 * rolling cache breakpoint (markBreakpoint marks text, never this message).
 * So a picture replaced by a newer one changes only the last message, and
 * nothing a cache already holds; a picture kept in the history instead would
 * be paid for on every later request, or break the cache when taken out.
 * A model that does not take pictures (cfg.images false), or refused them
 * once this run, gets none: what reaches it is only the tools' text.
 */
function pictureTail(cfg: ProviderConfig, pictures: RequestPlan['pictures'], disabled: Set<string>): WireMessage | null {
  if (!pictures?.length || cfg.images === false || disabled.has('pictures')) return null;
  return {
    role: 'user',
    content: [
      { type: 'text', text: PICTURE_TAIL_TEXT },
      ...pictures.map((p) => ({ type: 'image_url', image_url: { url: `data:${p.mime};base64,${p.data}` } }))
    ]
  };
}

/** Builds one request body, leaving out whatever this endpoint has refused. */
export function buildBody(cfg: ProviderConfig, { turn, tools, lastCall, epochIndex, chatId, relax, pictures, sourceNote }: RequestPlan,
  disabled: Set<string>): RequestBody {
  const messages = buildMessages(disabled.has('cache') ? { ...cfg, cache: false } : cfg, turn, epochIndex);
  // Changing edit sources belong after the cache breakpoints, like tool pictures.
  if (sourceNote && !lastCall) messages.push({ role: 'user', content: sourceNote });
  const tail = pictureTail(cfg, pictures, disabled);
  if (tail) messages.push(tail);
  const body: RequestBody = {
    // Gateway-specific routing/knobs first, so nothing below can be clobbered.
    ...(cfg.extraBody || {}),
    model: cfg.model,
    messages,
    stream: true
  };

  // Last resort after the pinned provider has refused us repeatedly. Pinning
  // exists to keep the prompt cache on one upstream, but a warm cache is worth
  // less than a turn that finishes, so the pin yields before the turn does.
  if (relax && body.provider && body.provider.allow_fallbacks === false) {
    body.provider = { ...body.provider, allow_fallbacks: true };
  }

  // session_id is an OpenRouter field. Sending it anywhere else risks a strict
  // server rejecting an unknown key over something that would do nothing.
  if (isOpenRouter(cfg) && chatId && body.session_id == null) {
    body.session_id = String(chatId).slice(0, 256);
  }

  // Rolling mode: the gateway advances the breakpoint to the last cacheable
  // block itself, which is the only shape that keeps caching across client-side
  // tool results in an agentic loop.
  if (!disabled.has('cache') && cacheMode(cfg) === 'rolling') {
    body.cache_control = cacheDirective(cfg);
  }

  if (!disabled.has('stream_options')) body.stream_options = { include_usage: true };
  // Only send the sampling knobs that were actually set, so an unset one gets
  // the provider's default instead of ours.
  if (cfg.temperature != null) body.temperature = cfg.temperature;
  if (cfg.maxTokens != null) body.max_tokens = cfg.maxTokens;
  if (cfg.thinkingLevel && !disabled.has('thinking')) applyThinking(body, cfg, cfg.thinkingLevel);
  if (tools.length) {
    // The tool block stays in the request even on the final pass: dropping it
    // would change the cached prefix. `tool_choice: none` is what blocks the call.
    body.tools = tools;
    if (lastCall && !disabled.has('tool_choice')) body.tool_choice = 'none';
  }
  return body;
}

/**
 * Failures worth trying again: a busy or briefly broken upstream, not a bad
 * request. A rate limit is the common one, and it is the reason this exists --
 * pinning to a single provider for cache stability means its rate limit is now
 * the whole budget, and a 429 used to end the turn outright.
 */
const TRANSIENT = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const MAX_RETRIES = 4;
// Rounds re-run after the stream itself fails, on top of post()'s retries.
export const STREAM_RETRIES = 2;

/** A failure reported inside an otherwise successful stream. */
export class StreamError extends Error {}
// How many refusals to take from a pinned provider before trying another one.
// Waiting out the full backoff first is the wrong trade: a provider that is
// rate-limited on its shared pool is usually limited for longer than any
// backoff we are willing to sit through, and a cold cache costs far less than
// half a minute of nothing.
const RELEASE_PIN_AFTER = 2;

/** How long to wait: what the provider asked for, else backing off with jitter. */
export function retryDelay(res: Response | null, attempt: number): number {
  const header = res?.headers?.get?.('retry-after');
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 30000);
    const when = Date.parse(header);
    if (!Number.isNaN(when)) return Math.min(Math.max(when - Date.now(), 0), 30000);
  }
  // Jittered, so two tabs retrying the same upstream do not march in step.
  return Math.min(1000 * 2 ** attempt, 8000) * (0.5 + Math.random());
}

/** A sleep that a stop actually interrupts, rather than one you wait out. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Stopped.'));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('Stopped.'));
    }, { once: true });
    return undefined;
  });
}

/**
 * POSTs the completion, and if the gateway rejects it over one of the optional
 * knobs, drops that knob and retries. `disabled` is shared across the whole turn,
 * so we learn an endpoint's limits once rather than re-probing every round.
 *
 * A transient failure is retried on the same provider first -- that is the only
 * outcome that keeps both the turn and the prompt cache. Once those are spent,
 * a pinned route is released for one final attempt: a cold cache somewhere else
 * still beats losing the turn and everything already spent on it.
 */
export async function post(cfg: ProviderConfig, plan: RequestPlan, signal: AbortSignal | undefined,
  disabled: Set<string>, emit: Emit): Promise<Response> {
  let retries = 0;
  let relaxed = false;

  const pinned = cfg.extraBody?.provider?.allow_fallbacks === false;

  const backOff = async (res: Response | null, why: string) => {
    // A pin exists to keep the prompt cache on one upstream. Once that upstream
    // has refused us twice, the cache is not the binding constraint any more --
    // finishing the turn is. Retry elsewhere immediately rather than waiting.
    if (pinned && !relaxed && retries >= RELEASE_PIN_AFTER) {
      relaxed = true;
      emit({ type: EVENT.NOTICE, text: `${why} — releasing the provider pin (cache will be cold).`, retry: { attempt: retries, of: MAX_RETRIES } satisfies RetryInfo });
      return true;
    }
    if (retries < MAX_RETRIES) {
      retries++;
      const wait = retryDelay(res, retries);
      emit({
        type: EVENT.NOTICE,
        text: `${why} — retrying in ${(wait / 1000).toFixed(1)}s (${retries}/${MAX_RETRIES}).`,
        retry: { attempt: retries, of: MAX_RETRIES } satisfies RetryInfo
      });
      await sleep(wait, signal);
      return true;
    }
    return false;
  };

  for (;;) {
    let res;
    const body = buildBody(cfg, { ...plan, relax: relaxed }, disabled);
    plan.onRequest?.(body);
    // Waiting for the reply to start has the same limit as a silence inside
    // it; the timer stops once headers arrive, so it never cuts a long stream.
    const waiting = new AbortController();
    const waitTimer = setTimeout(() => waiting.abort(new StallError(`the model did not answer for ${Math.round(streamStallMs() / 1000)} s`)), streamStallMs());
    try {
      res = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: signal ? AbortSignal.any([signal, waiting.signal]) : waiting.signal,
        // Local runtimes are usually keyless, and the ranking headers are
        // OpenRouter's own -- neither belongs on a request to someone else.
        headers: {
          'content-type': 'application/json',
          ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
          ...(isOpenRouter(cfg)
            ? {
                'http-referer': 'https://github.com/TinySuiteHQ/tinywebui',
                'x-title': 'TinyWebUI'
              }
            : {})
        },
        body: JSON.stringify(body)
      });
    } catch (err) {
      // A dropped connection looks like nothing at all, so it is judged here
      // rather than by a status code. A stop is not a failure to retry.
      if (signal?.aborted) throw err;
      const why = waiting.signal.aborted ? (waiting.signal.reason as Error).message : `Network error (${err.message})`;
      if (await backOff(null, why)) continue;
      throw waiting.signal.aborted
        ? new ConnectionError(cfg, (waiting.signal.reason as Error).message, 'silent')
        : new ConnectionError(cfg, err.cause?.message ? `${err.message}: ${err.cause.message}` : err.message);
    } finally {
      clearTimeout(waitTimer);
    }

    if (res.ok && res.body) return res;

    const text = await res.text();

    // A knob this endpoint refuses is not transient; dropping it is the fix.
    const culprit = res.status >= 400 && res.status < 500
      ? OPTIONAL.find((o) => !disabled.has(o.drop) && o.probe.test(text))
      : null;
    if (culprit) {
      disabled.add(culprit.drop);
      emit({ type: EVENT.NOTICE, text: `Provider rejected ${culprit.drop}; retrying without it.` });
      continue;
    }
    // Pictures from tools are extra, like the knobs above: a model that
    // refuses them (whatever its entry says) answers from the tools' text.
    // Dropped for the rest of the run, since `disabled` is the run's.
    if (res.status >= 400 && res.status < 500 && !disabled.has('pictures') && pictureTail(cfg, plan.pictures, disabled)) {
      disabled.add('pictures');
      emit({ type: EVENT.NOTICE, text: 'The model can\'t take pictures; continuing without them.' });
      continue;
    }

    if (TRANSIENT.has(res.status)) {
      if (await backOff(res, `Provider returned ${res.status}`)) continue;
      throw new ConnectionError(cfg, `${res.status} ${res.statusText}: ${text.slice(0, 500)}`, 'refusing');
    }

    // A model with no vision support rejects image content with a 4xx rather
    // than any dedicated status code, and the raw provider text is often just
    // an opaque "invalid content" -- naming the actual cause here is the
    // difference between that and a clear, actionable error in the transcript.
    const hasImage = plan.turn.some((m) => Array.isArray(m.content)
      && m.content.some((p) => p?.type === 'image_url'));
    if (hasImage && res.status >= 400 && res.status < 500) {
      throw new Error(
        `This model doesn't appear to support image input. `
        + `Provider said: ${res.status} ${res.statusText}: ${text.slice(0, 300)}`
      );
    }

    throw new Error(`${res.status} ${res.statusText}: ${text.slice(0, 500)}`);
  }
}

/**
 * How long a provider may send nothing at all, before its reply starts or
 * between two pieces of it, before the request is given up. Generous, since a
 * local model can think over a long prompt for minutes before its first byte;
 * without any limit, a provider that stalls holds the chat busy until someone
 * presses Stop, and an automation nobody watches forever.
 * $TINYWEBUI_STREAM_STALL_MS overrides it (the tests make it short).
 */
export const streamStallMs = () => Number(process.env.TINYWEBUI_STREAM_STALL_MS) || 300_000;

export class StallError extends Error {}

/**
 * The model could not be reached, with every retry spent: its server is down,
 * the address is wrong, or it stopped answering. The message names the model
 * in words a person can act on; `detail` keeps what actually happened.
 */
export class ConnectionError extends Error {
  detail: string;
  constructor(cfg: { model: string, baseUrl: string }, detail: string, how: 'unreachable' | 'silent' | 'refusing' = 'unreachable') {
    let where = cfg.baseUrl;
    try { where = new URL(cfg.baseUrl).host; } catch { /* not a URL: say it as written */ }
    const name = cfg.model || where;
    super(how === 'silent' ? `${name} didn't answer` : how === 'refusing' ? `${name} is unavailable right now` : `Couldn't connect to ${name}`);
    this.detail = `${detail} (${where})`;
  }
}

/** One read of the stream, or a StallError once it has been silent for `ms`. */
async function readOrStall(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StallError(`the model sent nothing for ${Math.round(ms / 1000)} s, so the request was given up`)), ms);
  });
  try { return await Promise.race([reader.read(), stalled]); } finally { clearTimeout(timer); }
}

export async function* streamChunks(res: Response): AsyncGenerator<Chunk> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const stallMs = streamStallMs();
  let buf = '';
  while (true) {
    let read;
    try { read = await readOrStall(reader, stallMs); } catch (err) {
      reader.cancel().catch(() => { /* the connection is being dropped anyway */ });
      throw err;
    }
    const { done, value } = read;
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try { yield JSON.parse(data); } catch { /* keepalive / partial */ }
    }
  }
}
