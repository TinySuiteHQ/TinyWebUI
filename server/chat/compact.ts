import { textMap, EXPAND_CONTEXT } from '../tools/context_tool.ts';
import { parseColumn, type Store } from '../store/index.ts';
import type { ChatRow } from '../store/chats.ts';
import type { MessageRow } from '../store/messages.ts';
import type { ChatMessage, Content, ToolCall, ToolDef } from '../harness/types.ts';
import type { Attribution } from '../harness/attribution.ts';

/**
 * Context compaction.
 *
 * The append-only rule is what makes prompt caching work: every provider caches
 * on an exact prefix match, so rewriting an earlier message throws away the
 * cache from that point on. But nothing ever leaving is how a four-message
 * research chat reaches 150k tokens, because every tool result is replayed in
 * full on every subsequent turn.
 *
 * The resolution is to rewrite rarely and then stop. When the prompt crosses a
 * threshold we demote old tool results to stubs exactly once, write the stubs
 * back to the store, and from then on that prefix is frozen and byte-identical
 * again. One cache miss buys many cheap turns. The alternative -- ageing
 * messages out every turn -- changes the prefix on every request and never
 * caches anything.
 *
 * Two invariants everything here depends on:
 *
 *  1. Deterministic. A stub is a pure function of the artifact. No model call,
 *     no timestamp, no counter. It is also stored rather than recomputed, so a
 *     later change to this file cannot disturb a frozen prefix.
 *  2. Tool-agnostic. Tool output is an opaque blob from an arbitrary MCP
 *     server. Nothing below may look at a tool's name or know its schema; the
 *     only structure we infer is generic (JSON, XML-ish, or neither).
 */

export const DIGEST_HEAD = 400;
export const DIGEST_TAIL = 200;

/**
 * A one-line shape hint, derived only from generic structure. Gives the model
 * enough to judge whether re-reading is worth an expand_context call, without
 * the stub pretending to summarise content it has not understood.
 */
function outline(text: string) {
  const trimmed = text.trim();

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return `json array, ${parsed.length} item(s)`;
      if (parsed && typeof parsed === 'object') {
        const keys = Object.keys(parsed);
        const shown = keys.slice(0, 12).join(', ');
        return `json object, keys: ${shown}${keys.length > 12 ? `, +${keys.length - 12} more` : ''}`;
      }
    } catch { /* not JSON after all; fall through */ }
  }

  // XML-ish covers a lot of MCP output without committing to a parser.
  const tags = trimmed.match(/<([a-zA-Z][\w:.-]*)(?=[\s/>])/g);
  if (tags && tags.length >= 2) {
    const counts = new Map<string, number>();
    for (const t of tags) {
      const name = t.slice(1);
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    // Sorted by count, then name, so the line is stable for identical input.
    const top = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([name, n]) => `${name}×${n}`);
    return `tags: ${top.join(', ')}`;
  }

  const lines = trimmed ? trimmed.split('\n').length : 0;
  return `plain text, ${lines} line(s)`;
}

/**
 * Builds the stub that replaces a tool result on the wire. Head and tail are
 * kept verbatim because the ends of a tool result are where the useful framing
 * usually is, and because a verbatim excerpt cannot hallucinate.
 */
export function digest(artifact: { id: string; tool_name?: string | null; content?: string | null },
  { head = DIGEST_HEAD, tail = DIGEST_TAIL } = {}): string {
  const text = artifact.content ?? '';
  const len = text.length;
  const id = artifact.id;
  const name = artifact.tool_name || 'tool';

  if (len <= head + tail) {
    // Nothing to gain; keep it whole rather than emit a stub bigger than its source.
    return text;
  }

  const elided = len - head - tail;
  // Only for prose: a JSON or XML outline already names its own structure, and
  // the model greps those by key or tag rather than paging through them.
  const shape = outline(text);
  const map = shape.startsWith('plain text') ? textMap(text) : '';
  return [
    `[compacted: artifact ${id} · ${name} · ${len.toLocaleString('en-US')} chars · ${shape}]`,
    ...(map ? [map] : []),
    text.slice(0, head),
    `\n… ${elided.toLocaleString('en-US')} chars elided …\n`,
    text.slice(len - tail),
    `[Full output retained. Read it with ${EXPAND_CONTEXT}("${id}", grep=... or offset/limit).]`
  ].join('\n');
}

/** What one image is counted as, in characters of text (about 1.5k tokens). */
export const IMAGE_CHARS = 6000;

/** Rough size of a tool block, so a large MCP toolset isn't mistaken for history. */
export function estimateToolTokens(tools: ToolDef[] = []): number {
  return tools.length ? Math.ceil(JSON.stringify(tools).length / 4) : 0;
}

/** Rough size of the wire payload, for when a provider reports no usage at all. */
export function estimateTokens(wireMessages: { content?: Content; tool_calls?: ToolCall[] }[]): number {
  let chars = 0;
  for (const m of wireMessages) {
    if (typeof m.content === 'string') chars += m.content.length;
    else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === 'text') chars += p.text!.length;
        // Base64 length says nothing about what an image costs; providers bill
        // a tile-based figure in the low thousands of tokens.
        else if (p.type === 'image_url') chars += IMAGE_CHARS;
      }
    }
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  return Math.ceil(chars / 4);
}

/**
 * Decides whether this turn should open a new epoch, and what to demote.
 *
 * Returns null when nothing should change -- which is the common case, and the
 * case that keeps the prefix cached. Called once at the start of a turn, never
 * mid-turn, so within a turn the prefix only ever grows.
 */
export interface EpochPlan { boundarySeq: number; targets: MessageRow[] }

export function planEpoch(rows: MessageRow[], { threshold, keepTurns, promptTokens }:
  { threshold: number; keepTurns: number; promptTokens: number }): EpochPlan | null {
  if (!(promptTokens > threshold)) return null;

  // Everything from the Nth-from-last user message onward stays verbatim: the
  // model is most likely to still be working from the recent turns.
  const userSeqs = rows.filter((r) => r.role === 'user').map((r) => r.seq);
  if (userSeqs.length <= keepTurns) return null;
  const boundarySeq = userSeqs[userSeqs.length - keepTurns];

  // Old images go the same way as old tool output: they are resent in full on
  // every turn, and unlike text nothing ever shrinks them otherwise.
  const targets = rows.filter((r) => r.seq < boundarySeq && (
    (r.role === 'tool' && r.artifact_id && !r.stub_text)
    || (r.images_json && !r.images_dropped)
  ));
  // No candidates means bumping the epoch would cost a cache miss for nothing.
  if (!targets.length) return null;

  return { boundarySeq, targets };
}

/**
 * Applies the plan: writes each stub back to the store and records the new
 * boundary. After this returns, the prefix up to `boundarySeq` is frozen --
 * stubs are persisted, so every later rebuild produces identical bytes.
 */
export function applyEpoch(store: Store, chat: ChatRow, plan: EpochPlan, { minSaved = 0 } = {}):
  { epoch: number; boundarySeq: number; saved: number } | null {
  // Stubs are worked out before anything is written: an epoch costs a full
  // cache miss, so one that would only shave a few hundred characters is not
  // worth opening, and the check has to happen before the store is touched.
  const stubs: [number, string][] = [];
  let saved = 0;
  const drops: number[] = [];
  for (const row of plan.targets) {
    if (row.role !== 'tool') {
      drops.push(row.id);
      saved += (parseColumn(row.images_json, 'array')?.length || 0) * IMAGE_CHARS;
      continue;
    }
    const artifact = store.messages.getArtifact(row.artifact_id!, chat.id);
    if (!artifact) continue;
    const stub = digest(artifact);
    if (stub.length >= (row.content?.length ?? 0)) continue;
    stubs.push([row.id, stub]);
    saved += (row.content?.length ?? 0) - stub.length;
  }
  if (!saved || saved < minSaved) return null;
  for (const [id, stub] of stubs) store.messages.setStub(id, stub);
  for (const id of drops) store.messages.dropImages(id);
  const epoch = chat.epoch + 1;
  store.chats.touch(chat.id, { epoch, boundary_seq: plan.boundarySeq });
  return { epoch, boundarySeq: plan.boundarySeq, saved };
}

/**
 * The hard window: what happens when stubbing is not enough.
 *
 * Compaction only ever shrinks tool output and images, so a long conversation
 * of plain text has nothing to give back and would grow until the provider
 * refuses it outright. Past `maxTokens` the oldest turns leave the wire
 * entirely. The cut always lands on a user message, so no tool call is ever
 * separated from its result, and it moves back far enough to bring the history
 * down to `targetTokens` -- a big step taken rarely, since every move is a full
 * cache miss, the same trade an epoch makes. The last `keepTurns` turns are
 * never cut, whatever they cost.
 *
 * Returns the new first visible seq, or null to leave the window where it is.
 * `rows` must already be what the model would see (window applied, stubs in).
 */
export function planWindow(rows: MessageRow[], { maxTokens, targetTokens, keepTurns, toWire }:
  { maxTokens: number; targetTokens: number; keepTurns: number; toWire: (row: MessageRow) => ChatMessage }): number | null {
  if (!(maxTokens > 0)) return null;
  const sizes = rows.map((r) => estimateTokens([toWire(r)]));
  let total = sizes.reduce((a, b) => a + b, 0);
  if (total <= maxTokens) return null;

  const userIdx = rows.map((r, i) => (r.role === 'user' ? i : -1)).filter((i) => i >= 0);
  if (userIdx.length <= keepTurns) return null;
  const lastCut = userIdx[userIdx.length - keepTurns];

  let cut = 0;
  for (const i of userIdx) {
    if (i === 0) continue;
    if (i > lastCut) break;
    for (let k = cut; k < i; k++) total -= sizes[k];
    cut = i;
    if (total <= targetTokens) break;
  }
  return cut > 0 ? rows[cut].seq : null;
}

/**
 * Applies a window to stored rows: drops what is before it and marks the
 * first remaining message so the model knows the conversation did not start
 * there. Pure and deterministic, so every rebuild sends the same bytes.
 */
export function windowRows(rows: MessageRow[], windowSeq: number, { summarized = false, omitted = 0 } = {}): MessageRow[] {
  if (!(windowSeq >= 0)) return rows;
  const kept = rows.filter((r) => r.seq >= windowSeq);
  const dropped = omitted + rows.length - kept.length;
  if (!dropped || !kept.length || kept[0].role !== 'user') return kept;
  const note = `[Earlier conversation omitted: ${dropped} message${dropped === 1 ? '' : 's'} before this`
    + ' point were removed to keep the conversation within the context window. '
    + (summarized
      ? 'They are summarised in the system prompt; if something you need is missing there, ask the user.]'
      : 'If something from before is needed and is not restated here, ask the user.]');
  return [{ ...kept[0], content: `${note}\n\n${kept[0].content ?? ''}` }, ...kept.slice(1)];
}

/**
 * What one estimated token is worth in the provider's count, from the newest
 * round that has both: our estimate is characters/4, and a tokenizer can be a
 * good way off that (code, other scripts). Past a factor of two either way it
 * is more likely a different request than a different tokenizer, so it is not used.
 */
export function calibration(rows: MessageRow[], model?: string, entryId?: string | null): number | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].role !== 'assistant' || !rows[i].usage_json) continue;
    if (model !== undefined && rows[i].model !== model) continue;
    if (entryId !== undefined && (rows[i].entry_id ?? null) !== entryId) continue;
    // A stored column: each field is checked before it is used.
    const a = parseColumn(rows[i].usage_json, 'object')?.attribution as Partial<Attribution> | undefined;
    const input = a?.version === 1 ? a.input : undefined;
    if (input?.source !== 'provider' || typeof input.total !== 'number' || !Number.isSafeInteger(input.total) || input.total <= 0) continue;
    if (!Array.isArray(input.buckets)) return null;
    let estimated = 0;
    for (const bucket of input.buckets) {
      if (!bucket || typeof bucket.category !== 'string' || !bucket.category ||
          !Number.isSafeInteger(bucket.tokens) || (bucket.category !== 'provider_delta' && bucket.tokens < 0)) return null;
      if (bucket.category !== 'provider_delta') estimated += bucket.tokens;
    }
    if (!(estimated > 0)) return null;
    const ratio = input.total / estimated;
    return ratio >= 0.5 && ratio <= 2 ? ratio : null;
  }
  return null;
}

export function replyReservation(window: number, maxTokens: unknown): number {
  return typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0
    ? Math.ceil(maxTokens) : Math.min(8192, Math.floor(window * 0.15));
}

export function remainingContext(window: number, maxTokens: unknown, estimatedInput: number): number {
  return Math.floor(window * (1 - WINDOW_MARGIN)) - replyReservation(window, maxTokens) - estimatedInput;
}

/** Kept free of the window for the estimate being off. */
export const WINDOW_MARGIN = 0.05;
/** Compaction starts at this share of the history budget; trimming at all of it. */
export const COMPACT_AT = 0.75;

/**
 * The two history limits, fitted under the model's context window when it is
 * known. `compactThreshold` and `maxHistoryTokens` are the same for every
 * model, so on a small window a request could be refused before either moved:
 * the budget is the window less the system prompt and tools (`overhead`, in
 * the provider's tokens), what is kept for the reply, and a margin for the
 * estimate being off. Trimming starts at the budget and compaction at three
 * quarters of it, unless the settings already say less. With a window, a
 * hard limit of 0 (never trim) still yields to it: past the window the
 * request is refused anyway. Values are in the provider's tokens.
 */
export function fitToWindow({ threshold, maxHistory, maxTokens }: { threshold: number; maxHistory: number; maxTokens: number | null },
  { window, overhead }: { window: number | null; overhead: number }): { threshold: number; maxHistory: number } {
  if (!(window && window > 0)) return { threshold, maxHistory };
  // Unset, the reply's room is a guess: enough for a long answer without eating a small window.
  const reply = replyReservation(window, maxTokens);
  const budget = Math.max(1, remainingContext(window, reply, overhead));
  return {
    maxHistory: maxHistory > 0 ? Math.min(maxHistory, budget) : budget,
    threshold: threshold > 0 ? Math.min(threshold, Math.floor(budget * COMPACT_AT)) : threshold
  };
}
