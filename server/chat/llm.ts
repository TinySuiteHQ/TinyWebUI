import { createHash } from 'node:crypto';
import { attributeRequest, completeAttribution, markFinal, type InputEstimate, type SystemPart } from '../harness/attribution.ts';
import { toWire, parseColumn, AUX_KIND, ALL_USERS, type Store } from '../store/index.ts';
import type { MessageRow, NewMessage } from '../store/messages.ts';
import type { PrefixFingerprint, StoredUsage } from '../store/usage.ts';
import type { Config } from '../config/config.ts';
import type { McpHub } from '../mcp.ts';
import type { AskOutcome, AskRequest } from '../tools/types.ts';
import type { ChatMessage, Emit, Picture, ReasoningDetail, RequestBody, ToolCall, ToolDef, Usage } from '../harness/types.ts';
import { toolExecutor, type Approve, type Hooks } from './tool_executor.ts';
import { ASK_USER } from '../tools/ask_tool.ts';
import { openTasksNote } from '../tools/task_tool.ts';
import { runAgentLoop, runHooks } from '../harness/agent.ts';
import { needsReply, replyInstruction, emDashFilter, noEmDash } from '../assistant/assistant.ts';
import type { ToolArgs } from '../tools/types.ts';
import type { SearchAs } from '../../shared/assistant.ts';
import { repairToolHistory } from '../harness/history.ts';
import { checkpointSource, checkpointSection, summarize } from '../harness/checkpoint.ts';
import { harnessBlock, budgetFooter } from '../harness/prompt.ts';
import { buildBody, isOpenRouter, post, streamChunks, retryDelay, sleep, STREAM_RETRIES, StreamError } from '../harness/provider.ts';
import { EVENT, type RetryInfo } from '../../shared/events.ts';
import {
  digest, planEpoch, applyEpoch, planWindow, windowRows, estimateTokens, estimateToolTokens, calibration, fitToWindow, remainingContext
} from './compact.ts';

/**
 * How much of the next prompt is conversation history -- the only part
 * compaction can shrink, and so the only part the threshold should measure.
 *
 * The provider's own count of the last request is the best number we have, but
 * it needs two corrections. It includes the system prompt and the tool block,
 * which on a setup with a few MCP servers can be tens of thousands of tokens by
 * itself; counting that against the threshold starts an epoch (a full cache
 * miss) on nearly every turn while saving next to nothing. And it counts
 * results that were stubbed on arrival at full size, because the turn that
 * fetched them sent them whole -- the next request sends the stub instead.
 */
/** The rounds a turn may take, before its last reply without tools. */
const roundsOf = (cfg: Pick<Config, 'maxToolRounds'>) => Math.max(1, cfg.maxToolRounds || 12);

/** Which MCP server offers a tool, for attribution; the built-ins have none. */
export const toolOwner = (hub: McpHub | null | undefined) => (name: string | undefined) => hub?.routes?.get(name!)?.server || 'built-ins';

/**
 * The system prompt as labelled parts, joined with blank lines into the real
 * one: Statistics and the context meter weigh them apart. Built once per turn
 * (after the window, so a checkpoint only changes it when the window moves,
 * a cold request anyway), so every round of it sends the same system bytes.
 * Server-level MCP guidance (call order, when to prefer one tool over
 * another) rides along after the harness block.
 */
export function systemPartsFor({ cfg, tools, mcpServers = null, hub, summary }:
  { cfg: Config; tools: ToolDef[]; mcpServers?: string[] | null; hub: McpHub | null | undefined; summary: string | null }): SystemPart[] {
  const harness = harnessBlock({
    maxRounds: roundsOf(cfg), hasTools: tools.length > 0, timeZone: cfg.timezone, progress: cfg.progressUpdates === true,
    canAsk: tools.some((t) => t.function?.name === ASK_USER)
  });
  return [
    { category: 'operator', text: cfg.systemPrompt },
    { category: 'harness', text: harness },
    { category: 'mcp_instructions', text: hub?.instructionsBlock?.(mcpServers) ?? '' },
    { category: 'checkpoint', text: summary ? checkpointSection(summary) : '' }
  ];
}

export const withSystemParts = <C extends Config>(cfg: C, parts: SystemPart[]): C =>
  ({ ...cfg, systemPrompt: parts.map((p) => p.text).filter(Boolean).join('\n\n') });

/**
 * Stored rows as the wire messages a request sends, and the index of the last
 * one inside the frozen prefix (the pinned breakpoint; -1 before the first
 * epoch, when nothing is frozen yet). Reasoning behind the frozen boundary
 * goes too: providers only need it echoed within the turn that made it, and
 * the boundary moves only at an epoch, a cold request anyway, so dropping it
 * never costs cache.
 */
export function wireHistory(rows: MessageRow[], boundarySeq: number, vision = true): { working: ChatMessage[]; epochIndex: number } {
  const seqOf = new Map<ChatMessage, number>();
  const working = repairToolHistory(rows.map((r) => {
    const w = toWire(!vision && r.images_json ? { ...r, images_dropped: 1 } : r);
    if (boundarySeq >= 0 && r.seq < boundarySeq) { delete w.reasoning_details; delete w.reasoning; }
    seqOf.set(w, r.seq);
    return w;
  }));
  // Found by seq, not row index: a repair can add or drop messages before it.
  const epochIndex = boundarySeq >= 0 ? working.findIndex((w) => seqOf.get(w)! >= boundarySeq) - 1 : -1;
  return { working, epochIndex };
}

/** An assistant round as stored: what the model sent, what it cost, and which model (and catalog entry) served it. */
export interface AssistantMessage extends ChatMessage { content: string | null; usage: StoredUsage; model: string; entry_id: string | null }
type SavedRound = { assistant: AssistantMessage; seq: number; hasReply: boolean };

function historyTokens(rows: MessageRow[], cfg: Config, tools: ToolDef[]) {
  const last = rows.findLastIndex((r) => r.usage_json);
  const reported = last >= 0 ? Number(parseColumn(rows[last]!.usage_json, 'object')?.prompt_tokens) || 0 : 0;
  // Providers disagree about reporting usage and some report none at all, so
  // fall back to a size estimate rather than never compacting.
  if (!reported) return estimateTokens(rows.map(toWire));

  const overhead = estimateTokens([{ content: cfg.systemPrompt }]) + estimateToolTokens(tools);
  let turnStart = last;
  while (turnStart > 0 && rows[turnStart].role !== 'user') turnStart--;
  let shrunk = 0;
  for (let i = turnStart; i < last; i++) {
    const r = rows[i];
    if (r.role === 'tool' && r.stub_text) shrunk += (r.content?.length ?? 0) - r.stub_text.length;
  }
  return Math.max(0, reported - overhead - Math.ceil(shrunk / 4));
}

/**
 * Whether the previous turn left a result that was sent whole then but goes
 * out as its stub from now on (the `maxInlineChars` case). Results past
 * `maxTurnChars` were already sent as stubs, so they change nothing.
 */
export function swapsStubThisTurn(rows: MessageRow[], cfg: Pick<Config, 'maxTurnChars'>): boolean {
  const users = rows.map((r, i) => (r.role === 'user' ? i : -1)).filter((i) => i >= 0);
  if (users.length < 2) return false;
  const turnCap = cfg.maxTurnChars || 0;
  return rows.slice(users[users.length - 2], users[users.length - 1]).some((r) =>
    r.role === 'tool' && r.stub_text && !(turnCap > 0 && (r.content?.length ?? 0) > turnCap));
}

/** How a turn in an assistant's thread differs (resolved by runs.ts from the assistant's definition). */
export interface AssistantRun {
  /** Its approval preset, over the workspace's rule; null defers. */
  policy: ((name: string, args: ToolArgs) => 'ask' | 'auto' | null) | null;
  screenshots: boolean;
  /** Its text never carries an em dash (noEmDash). */
  plain: boolean;
  /** One more request turns a report into a short message. */
  replyPass: boolean;
  /** Its own memory: the identity it reaches per-person servers as, or null for the person's. */
  persona: string | null;
}

/**
 * One chat turn: decides compaction and the hard window up front, then drives
 * the generic loop in agent.js with TinyWebUI's runtime -- the provider stream,
 * the tool policy, and persistence. `emit(event)` is called for every UI event.
 * Returns the model's final reply, if it gave one.
 */
export async function runChat({
  cfg, chatId, store, tools, mcpServers = null, hub, emit, signal, historyFromSeq = null, unattended = false,
  // The catalog entry `cfg` was built from, recorded on each assistant round; null with no catalog.
  entryId = null,
  // (call) => Promise<'allow' | 'always' | 'deny'>. Asked for each call the
  // approval policy stops; without it such calls are declined, never run.
  approve = null,
  // Extra lifecycle hooks (see agent.js), run after the built-in ones.
  hooks = {},
  // () => string[]: steering input queued while this run works, taken at each
  // safe boundary. Persisted and shown as ordinary user messages.
  takeInput = null,
  // ({ question, choices, allowFreeText }) => Promise<{ answered, answer? , reason? }>:
  // puts an ask_user question to the user. Absent on unattended runs.
  askUser = null,
  // A thread with an assistant (assistant/assistant.ts): its own approval
  // rule and memory identity, and a last request that turns the work into a
  // short message. null for an ordinary chat.
  assistant = null, workspaceAll, roleApproval, images,
  // Which of the person's other conversations its tools may read (assistant/chat_access.ts).
  searchAs = [],
  // How many tokens a request to this model may hold, when known (its setting
  // or its endpoint): compaction and the hard window fit under it.
  contextWindow = null
}: {
  cfg: Config; chatId: string; store: Store; tools: ToolDef[]; mcpServers?: string[] | null; hub: McpHub; emit: Emit; signal?: AbortSignal; entryId?: string | null;
  historyFromSeq?: number | null; unattended?: boolean; approve?: Approve | null; hooks?: Hooks;
  takeInput?: (() => string[] | Promise<string[]>) | null; askUser?: ((request: AskRequest) => Promise<AskOutcome>) | null;
  workspaceAll?: boolean; roleApproval?: string; searchAs?: readonly SearchAs[];
  images?: import('../tools/image_tool.ts').ImageRun;
  assistant?: AssistantRun | null; contextWindow?: number | null;
}): Promise<string | null> {
  const maxRounds = roundsOf(cfg);
  const owner = toolOwner(hub);

  // Optional request fields this endpoint has already refused, learned once per turn.
  const disabled = new Set<string>();

  // Automation executions remain ordinary, visible chat turns, but do not
  // inherit the conversation that happened before the automation was created.
  // The boundary is captured at launch so subsequent rounds still include all
  // messages generated by this execution.
  // One loader for every (re)read, so a reload after compaction can't drop the
  // automation boundary or the hard window.
  const scopeStart = Number.isSafeInteger(historyFromSeq) ? historyFromSeq : null;
  // A checkpoint written under another history boundary (an automation run
  // in the same chat, or the chat itself) summarises messages this run must
  // not see, so it only counts when the boundary matches.
  const checkpoint = () => {
    const raw = store.chats.byId(chatId)!.checkpoint_json;
    const cp = parseColumn(raw, 'object');
    // A summary that is not text is no summary: the window falls back to sending what it has.
    return cp && typeof cp.summary === 'string' && cp.scopeStart === scopeStart ? cp as { summary: string, scopeStart: unknown } : null;
  };
  const load = () => loadWindow(store, chatId, store.chats.byId(chatId)!.window_seq, Boolean(checkpoint()), scopeStart ?? 0);
  let rows = load();
  const chat = store.chats.byId(chatId)!;
  const keepTurns = Math.max(1, cfg.keepTurns || 2);

  // Compaction is decided once, here, before the first request of the turn --
  // never between rounds. Within a turn the prefix may only grow, so a round
  // can always read back what the previous round wrote to the cache.
  // A result stubbed for later turns only flips to its stub now, so this
  // request is cold from that message on whatever we do. An epoch opened now
  // rides on that miss for free instead of costing its own later.
  const stubSwap = swapsStubThisTurn(rows, cfg);
  // Both limits fit under the model's window when it is known (fitToWindow),
  // counted in the provider's tokens through this chat's own scale.
  const scale = contextWindow ? calibration(rows, cfg.model, entryId ?? null) ?? 1 : 1;
  const assess = (candidate: MessageRow[], summary: string | null) =>
    measureContext({ cfg, tools, sourceNote: images?.sourceNote, mcpServers, hub, summary, rows: candidate, boundary: store.chats.byId(chatId)!.boundary_seq, scale, chatId });
  const assessment = assess(rows, checkpoint()?.summary ?? null);
  const limits = fitToWindow(
    { threshold: cfg.compactThreshold || 0, maxHistory: cfg.maxHistoryTokens || 0, maxTokens: assessment.reply },
    { window: contextWindow, overhead: assessment.overhead });
  const checkCapacity = (body: RequestBody, estimated: number) => {
    if (contextWindow && remainingContext(contextWindow, outputLimit(body), Math.ceil(scale * estimated)) < 0) {
      throw new Error('This request may exceed the model’s context window. Shorten the request, reduce the reply limit or enabled tools, or choose a model with a larger window.');
    }
  };
  const threshold = limits.threshold;
  if (threshold > 0) {
    const plan = planEpoch(rows, {
      threshold,
      keepTurns,
      promptTokens: stubSwap ? Infinity : historyTokens(rows, cfg, tools)
    });
    const done = plan && applyEpoch(store, chat, plan, { minSaved: cfg.compactMinSaved || 0 });
    if (done) {
      rows = load();
      // Not in an assistant's thread (nor the window's notice below): it reads
      // as messages from a person, and housekeeping is not one of them.
      if (!assistant) emit({
        type: EVENT.NOTICE,
        text: `Context compacted (epoch ${done.epoch}): ${done.saved.toLocaleString('en-US')} chars of earlier tool output and images moved out of the window. Use expand_context to read any of it.`
      });
      emit({ type: EVENT.COMPACTED, epoch: done.epoch, boundarySeq: done.boundarySeq, saved: done.saved });
    }
  }

  // The hard window, for when stubbing is not enough: a long conversation of
  // plain text has nothing for an epoch to shrink. Checked after the epoch so
  // it only ever moves when compaction has already done what it can.
  // planWindow weighs rows by estimate, so the limit goes back into estimated tokens.
  const maxHistory = limits.maxHistory > 0 ? Math.max(1, Math.floor(limits.maxHistory / scale)) : 0;
  const cut = planWindow(rows, {
    maxTokens: maxHistory, targetTokens: Math.floor(maxHistory / 2), keepTurns, toWire
  });
  if (cut != null) {
    const before = rows.length;
    const retained = loadWindow(store, chatId, cut, false, scopeStart ?? 0);
    const bare = assess(retained, null);
    checkCapacity(bare.body, bare.input.estimatedTotal);
    let summary = cfg.llmCompaction
      ? await summarizeDropped({ cfg, store, chatId, emit, signal, previous: checkpoint(), checkCapacity,
        dropped: store.messages.list(chatId, rows[0]?.seq ?? scopeStart ?? 0, cut) })
      : null;
    let candidate = summary ? loadWindow(store, chatId, cut, true, scopeStart ?? 0) : retained;
    const next = summary ? assess(candidate, summary) : bare;
    if (summary && contextWindow && remainingContext(contextWindow, next.reply, Math.ceil(scale * next.input.estimatedTotal)) < 0) {
      summary = null;
      candidate = retained;
    }
    // One statement, so a checkpoint is never stored against the wrong window.
    store.chats.touch(chatId, summary
      ? { window_seq: cut, checkpoint_json: JSON.stringify({ summary, throughSeq: cut - 1, scopeStart, model: cfg.model }) }
      : { window_seq: cut, checkpoint_json: null });
    rows = candidate;
    if (!assistant) emit({
      type: EVENT.NOTICE,
      text: `Context window full: the ${before - rows.length} oldest messages are no longer sent to the model (they stay in the transcript)`
        + (summary ? ' and are summarised for it instead.' : '.')
    });
  }

  const first = assess(rows, checkpoint()?.summary ?? null);
  checkCapacity(first.body, first.input.estimatedTotal);

  // Built once per turn, after the window, so every round of it sends the same
  // system bytes and a checkpoint only changes them when the window moves --
  // a cold request anyway. Kept apart so Statistics can say which part of the
  // system prompt costs what.
  const systemParts = systemPartsFor({ cfg, tools, mcpServers, hub, summary: checkpoint()?.summary ?? null });
  cfg = withSystemParts(cfg, systemParts);

  const { working, epochIndex } = wireHistory(rows, store.chats.byId(chatId)!.boundary_seq, cfg.images);

  // Whose turn this is, for MCP servers that keep data per user. Read from
  // the chat record, so it is the owner the route already authorised and not
  // anything the caller, the browser or the model could name.
  const userId = store.chats.get(chatId, ALL_USERS)?.user_id ?? null;
  const tools_ = toolExecutor({ cfg, images, chatId, userId, store, hub, offered: tools.map((t) => t.function.name), policy: assistant?.policy ?? null, workspaceAll, roleApproval, screenshots: assistant ? assistant.screenshots : true, persona: assistant?.persona ?? null, searchAs, emit, unattended, approve, askUser, footer: (round) => budgetFooter(round, maxRounds) + openTasksNote(store.chats.listTasks(chatId)), hooks, signal });
  const saved: SavedRound[] = [];
  const remember = (round: SavedRound) => { saved.push(round); };
  const appended = await runAgentLoop<AssistantMessage, NewMessage>({
    messages: working,
    maxRounds,
    signal,
    runtime: {
      onEvent: emit,
      streamTurn: ({ messages, lastCall, pictures }) => streamTurn({
        cfg, entryId, chatId, store, emit, signal, disabled, tools, epochIndex, messages, lastCall, pictures, sourceNote: images?.sourceNote, stubSwap, plain: Boolean(assistant?.plain),
        attributionContext: { systemParts, owner }, checkCapacity,
        onSaved: remember
      }),
      executeToolBatch: tools_.execute,
      pendingInput: takeInput && (async () => (await takeInput()).map((content) => {
        const msg = { role: 'user' as const, content };
        store.messages.add(chatId, msg);
        emit({ type: EVENT.USER, content });
        return { wire: msg, message: msg };
      })),
      shouldContinue: async ({ round, assistant, results }) => {
        if (tools_.stopRequested()) return false;
        try {
          return !(await runHooks(hooks.afterTurn, { round, assistant, results, signal }, (o) => Boolean(o.stop)));
        } catch (err) {
          if (signal?.aborted) throw err;
          // Stopping is the one outcome that cannot leave the transcript
          // half-built: the batch is complete, and no model call is pending.
          emit({ type: EVENT.NOTICE, text: `Turn hook failed (${err.message}) — stopping here.` });
          return false;
        }
      }
    }
  });
  // The assistant's reply: the work above ends in a full answer; one more
  // request turns it into the short message the person reads. Same tools and
  // prefix (tool_choice none), so it mostly reads from the cache. The full
  // answer stays stored, and is folded into the activity like any note.
  const draft = saved.at(-1);
  if (assistant?.replyPass && draft && !draft.assistant.tool_calls?.length && !signal?.aborted
      && needsReply(String(draft.assistant.content ?? ''), saved.some((x) => x.assistant.tool_calls?.length))) {
    // Reloading stored rows here would substitute next turn’s stubs for full tool results.
    const replyRequest: ChatMessage[] = [...working, { role: 'user', content: replyInstruction(cfg.progressUpdates === true) }];
    let announced = false;
    const reply = await streamTurn({
      cfg, entryId, chatId, store, emit, signal, disabled, tools, epochIndex, messages: replyRequest, lastCall: true, stubSwap, plain: assistant.plain,
      attributionContext: { systemParts, owner },
      checkCapacity: (body, estimated) => {
        checkCapacity(body, estimated);
        if (!announced) { announced = true; emit({ type: EVENT.REPLY }); }
      },
      onSaved: remember
    });
    appended.push(reply);
  }

  // Hand the client the exact turns we appended -- including tool calls
  // and results -- so the next request replays an identical prefix.
  // The last reply is only known to be the answer once the run has ended.
  const final = saved.at(-1);
  if (final && !final.assistant.tool_calls?.length && !signal?.aborted) {
    final.assistant.usage.attribution = markFinal(final.assistant.usage.attribution!);
    store.messages.updateUsage(chatId, final.seq, final.assistant.usage);
  }
  emit({ type: EVENT.DONE, messages: appended });
  if (final?.hasReply && appended.at(-1) === final.assistant && !final.assistant.tool_calls?.length && !signal?.aborted) {
    return final.assistant.content;
  }
  return null;
}

/**
 * One model request: posts it, streams the reply to the UI, and persists the
 * assistant message it assembles. The provider-specific half of a round.
 */
/**
 * A fingerprint of what one request asked the provider to cache, so a miss can
 * be pinned on us or on them. `chain[i]` hashes the tool block and messages
 * 0..i cumulatively, so two requests agree up to exactly the first message
 * whose bytes differ. `matched` is how many leading messages this request
 * shares byte-for-byte with the previous one in the same chat: a miss where
 * `matched` covers the whole previous request is the provider's, not ours.
 */
const lastChains = new Map<string, string[]>();
// Only the chats a server is actively serving matter; the oldest go first.
const MAX_CHAINS = 200;

function rememberChain(chatId: string, chain: string[]) {
  lastChains.delete(chatId);
  lastChains.set(chatId, chain);
  if (lastChains.size > MAX_CHAINS) lastChains.delete(lastChains.keys().next().value!);
}

export function prefixFingerprint(body: Pick<RequestBody, 'tools' | 'messages'>, previous: string[] | undefined): PrefixFingerprint {
  const h = createHash('sha256');
  h.update(JSON.stringify(body.tools || []));
  const tools = h.copy().digest('hex').slice(0, 8);
  const chain = body.messages.map((m) => {
    h.update(JSON.stringify(m));
    return h.copy().digest('hex').slice(0, 8);
  });
  let matched = 0;
  if (previous) while (matched < chain.length && chain[matched] === previous[matched]) matched++;
  return { tools, chain, matched, previous: previous ? previous.length : null };
}

export function loadWindow(store: Store, chatId: string, windowSeq: number, summarized: boolean, scopeStart = 0) {
  const from = Math.max(scopeStart, windowSeq);
  const omitted = from > scopeStart ? store.messages.count(chatId, scopeStart, from) : 0;
  return windowRows(store.messages.list(chatId, from), windowSeq, { summarized, omitted });
}

function outputLimit(body: RequestBody): number | null {
  const limits = [body.max_completion_tokens, body.max_tokens].filter(
    (limit): limit is number => typeof limit === 'number' && Number.isFinite(limit) && limit > 0);
  return limits.length ? Math.max(...limits) : null;
}

export function measureContext({ cfg, tools, sourceNote, mcpServers = null, hub, summary, rows, boundary, scale, chatId }: {
  cfg: Config; tools: ToolDef[]; mcpServers?: string[] | null; hub: McpHub | null; summary: string | null; rows: MessageRow[];
  boundary: number; scale: number; chatId?: string; sourceNote?: string;
}) {
  const systemParts = systemPartsFor({ cfg, tools, mcpServers, hub, summary });
  const { working, epochIndex } = wireHistory(rows, boundary, cfg.images);
  const requestCfg = withSystemParts(cfg, systemParts);
  const plan = { turn: working, tools, sourceNote, lastCall: false, epochIndex, chatId };
  const body = buildBody(requestCfg, plan, new Set());
  const empty = buildBody(requestCfg, { ...plan, turn: [] }, new Set());
  const attribution = { systemParts, owner: toolOwner(hub) };
  return {
    body, input: attributeRequest(body, attribution), reply: outputLimit(body),
    overhead: Math.ceil(scale * attributeRequest(empty, attribution).estimatedTotal)
  };
}

async function streamTurn({ cfg, entryId, chatId, store, emit, signal, disabled, tools, epochIndex, messages, lastCall, pictures, sourceNote, stubSwap, attributionContext, onSaved, checkCapacity, plain = false }: {
  // plain: the assistant chat's, whose text never carries an em dash (noEmDash).
  plain?: boolean;
  cfg: Config; entryId: string | null; chatId: string; store: Store; emit: Emit; signal?: AbortSignal; disabled: Set<string>; tools: ToolDef[];
  epochIndex: number; messages: ChatMessage[]; lastCall: boolean; stubSwap: boolean;
  // The newest pictures tools made this run; the reply pass sends none, since it only writes text.
  pictures?: Picture[]; sourceNote?: string;
  checkCapacity: (body: RequestBody, estimated: number) => void;
  attributionContext: Parameters<typeof attributeRequest>[1]; onSaved?: (round: SavedRound) => void;
}): Promise<AssistantMessage> {
  let input: InputEstimate | undefined;
  let prefix: PrefixFingerprint | undefined;
  const request = () => post(cfg, { turn: messages, tools, lastCall, epochIndex, chatId, pictures, sourceNote,
    onRequest: (body) => {
      input = attributeRequest(body, attributionContext);
      checkCapacity(body, input.estimatedTotal);
      // Only the system message and history persist across requests.
      prefix = prefixFingerprint({ tools: body.tools, messages: body.messages.slice(0, messages.length + 1) }, lastChains.get(chatId));
      // Marks a break we chose (see swapsStubThisTurn), so Statistics doesn't
      // report it as a prefix bug.
      if (stubSwap && prefix.previous != null && prefix.matched < prefix.previous) prefix.stubSwap = true;
      rememberChain(chatId, prefix.chain);
    }
  }, signal, disabled, emit);

  let content: string;
  let reasoning: string;
  let reasoningDetails: ReasoningDetail[];
  let toolCalls: ToolCall[];
  let usage: Usage | null;
  // Which upstream actually served this round. A gateway that routes one
  // model across several providers gives each its own cache, so a round that
  // lands somewhere new misses in full however stable the prefix was --
  // indistinguishable from a prefix bug unless the provider is on the record.
  let provider: string | null;
  let finishReason: string | null;

  // post() retries until the first byte. This covers what happens after it:
  // a stream that breaks or reports an upstream error part-way. The round is
  // repeated only while no answer text has reached the user -- a half-sent
  // tool call has run nothing and is simply discarded -- and never stored.
  for (let attempt = 0; ; attempt++) {
    content = ''; reasoning = ''; reasoningDetails = []; toolCalls = [];
    usage = null; provider = null; finishReason = null;
    const dashes = plain ? emDashFilter() : null;
    // post() has already spent its own retries on anything before the stream.
    const res = await request();
    try {
      for await (const chunk of streamChunks(res)) {
        if (chunk.usage) usage = chunk.usage;
        if (chunk.provider) provider = chunk.provider;
        // A failure after the 200 arrives in-band: an `error` object, or a choice
        // that finishes with reason "error". Either way the round did not happen.
        const finish = chunk.choices?.[0]?.finish_reason;
        if (chunk.error || finish === 'error') {
          throw new StreamError(chunk.error?.message || 'upstream error mid-stream');
        }
        if (finish) finishReason = finish;
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;
        // Reasoning is spelled differently per provider: `reasoning` on OpenRouter,
        // `reasoning_content` on DeepSeek/Qwen. Both are plain text deltas.
        const think = delta.reasoning ?? delta.reasoning_content;
        if (think) {
          reasoning += think;
          emit({ type: EVENT.REASONING, delta: think });
        }
        // Structured form, which has to be echoed back verbatim or providers reject
        // the follow-up request that carries tool results.
        for (const d of delta.reasoning_details || []) {
          const slot = (reasoningDetails[d.index ?? reasoningDetails.length] ||= { ...d, text: '' });
          if (d.text) slot.text += d.text;
          if (d.summary) slot.summary = (slot.summary || '') + d.summary;
        }
        if (delta.content) {
          content += delta.content;
          const shown = dashes ? dashes.push(delta.content) : delta.content;
          if (shown) emit({ type: EVENT.TEXT, delta: shown });
        }
        for (const tc of delta.tool_calls || []) {
          const slot = (toolCalls[tc.index] ||= { id: '', type: 'function', function: { name: '', arguments: '' } });
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.function.name += tc.function.name;
          if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
        }
      }
      const rest = dashes?.flush();
      if (rest) emit({ type: EVENT.TEXT, delta: rest });
      break;
    } catch (err) {
      if (signal?.aborted) throw err;
      if (content || attempt >= STREAM_RETRIES) {
        throw new Error(`The model's reply broke off part-way (${err.message}).`
          + (content ? ' Retry to run this round again.' : ''));
      }
      emit({
        type: EVENT.NOTICE, text: `Reply stream failed (${err.message}) — retrying the round (${attempt + 1}/${STREAM_RETRIES}).`,
        retry: { attempt: attempt + 1, of: STREAM_RETRIES } satisfies RetryInfo
      });
      await sleep(retryDelay(null, attempt + 1), signal);
    }
  }

  // Cut off by the output cap: say so, or a truncated tool call just looks
  // like the model writing bad arguments.
  if (finishReason === 'length') {
    emit({ type: EVENT.NOTICE, text: 'The reply hit the output token limit and was cut off (raise maxTokens if this recurs).' });
  }

  // Dropped before anything is stored: nothing will produce their results.
  // Attribute generated output before dropping refused calls or inserting UI notices.
  // onRequest has run: a stream only exists once its request was built.
  const attribution = completeAttribution(input!, usage, { content, reasoning,
    toolCalls: toolCalls.filter(Boolean), details: reasoningDetails.filter(Boolean) });
  if (lastCall) toolCalls.length = 0;

  // A reply with no text and no calls ends the turn with nothing to show --
  // most often the final pass on a provider that ignored tool_choice and
  // only tried to call more tools. Say so in the transcript rather than
  // leaving a blank bubble; stored like any answer, so the next turn's model
  // sees it too and knows the question went unanswered.
  const hasReply = Boolean(content.trim());
  if (!hasReply && !toolCalls.some(Boolean)) {
    content = lastCall
      ? '(No answer: the tool budget ran out and the model replied without text. Ask again'
        + ' to have it answer from what it gathered, or raise maxToolRounds.)'
      : '(The model returned an empty reply.)';
    emit({ type: EVENT.TEXT, delta: content });
  }

  // The model's own text is what it is billed and attributed on (above);
  // what is kept and replayed is what the person saw.
  if (plain) content = noEmDash(content);
  const assistant = { role: 'assistant', content: content || null } as AssistantMessage;
  // Keep both: `reasoning_details` is what the provider needs echoed back,
  // `reasoning` is the plain text the transcript replays from. Storing only
  // the former loses every thinking block when a saved chat is reopened.
  if (reasoningDetails.length) {
    const details = reasoningDetails.filter(Boolean);
    assistant.reasoning_details = details;
    if (!reasoning) reasoning = details.map((d) => d.text || d.summary || '').join('');
  }
  if (reasoning) assistant.reasoning = reasoning;
  if (toolCalls.length) assistant.tool_calls = toolCalls.filter(Boolean);
  // Usage rides on the message rather than living only in a transient event,
  // so a reopened chat can still show what each round cost and how much of it
  // was a cache read. Without that there is no way to tell whether any of the
  // caching or compaction work here is actually paying off.
  assistant.usage = {
    ...(usage || {}),
    attribution,
    ...(prefix ? { prefix } : {}),
    ...(provider ? { provider } : {}),
    ...(usage?.cost != null && isOpenRouter(cfg) && usage.cost_currency == null ? { cost_currency: 'USD' } : {})
  };
  // Snapshotted per-round rather than read back from config later -- the
  // model can change between chats (or mid-session), and usage history
  // should report what actually served the round, not whatever is current.
  assistant.model = cfg.model;
  // The provider id alone cannot tell apart entries built on the same model.
  assistant.entry_id = entryId;
  const seq = store.messages.add(chatId, assistant);
  onSaved?.({ assistant, seq, hasReply });
  if (usage) emit({ type: EVENT.USAGE, usage: assistant.usage });
  return assistant;
}

/**
 * Summarises the rows a window move is about to drop, merged with the
 * previous checkpoint. Returns the summary, or null after a notice when it
 * could not be made: the window then moves as it always has, dropping them
 * unsummarised, rather than failing the user's turn.
 */
async function summarizeDropped({ cfg, store, chatId, emit, signal, previous, dropped, checkCapacity }: {
  cfg: Config; store: Store; chatId: string; emit: Emit; signal?: AbortSignal;
  previous: { summary: string } | null; dropped: MessageRow[];
  checkCapacity: (body: RequestBody, estimated: number) => void;
}): Promise<string | null> {
  try {
    const { text } = await summarize({
      cfg, signal, emit,
      onRequest: (body) => checkCapacity(body, attributeRequest(body).estimatedTotal),
      // Raw rows, not the wire form: full tool text (cut down in the source)
      // and the artifact ids a stub would hide.
      source: checkpointSource({ previous: previous?.summary, rows: dropped.map((r) => ({
        role: r.role, content: r.content, artifact_id: r.artifact_id,
        tool_calls: parseColumn(r.tool_calls_json, 'array') as ToolCall[] | undefined
      })) }),
      onUsage: (usage) => usage && store.usage.addAuxiliary(chatId, { kind: AUX_KIND.CHECKPOINT, model: cfg.model, usage })
    });
    return text;
  } catch (err) {
    if (signal?.aborted) throw err;
    emit({ type: EVENT.NOTICE, text: `Could not summarise the earlier conversation (${err.message}); it is dropped without a summary.` });
    return null;
  }
}
