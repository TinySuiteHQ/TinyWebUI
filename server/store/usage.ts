import type { UsageActivity, UsageAmount, UsageBreakdown, UsageGroup, UsageReport, UsageRequest } from '../../shared/api.ts';
import { parseColumn } from './wire.ts';
import type { DatabaseSync } from 'node:sqlite';
import { scope, type Scope } from './scope.ts';
import type { Attribution, Bucket } from '../harness/attribution.ts';
import type { Usage } from '../harness/types.ts';

/** What an aux_usage row was spent on. */
export const AUX_KIND = { CHECKPOINT: 'checkpoint', TITLE: 'title' } as const;
import { inputTokens, outputTokens, cacheReads, tally, imageInput, imageOutput, unsplitTokens, hasImageUsage } from '../../shared/usage.ts';

// Token and cost statistics over stored messages.
// One area of the Store; see index.js.

/** The request fingerprint streamTurn() stores with a round (prefixFingerprint in chat/llm.js). */
export interface PrefixFingerprint { tools: string; chain: string[]; matched: number; previous: number | null; stubSwap?: true }

/** A round's usage as stored: the provider's object plus what the server adds to it. */
export interface StoredUsage extends Usage {
  attribution?: Attribution;
  prefix?: PrefixFingerprint;
  provider?: string;
}

interface AttributionSide { total: number; reported: number; buckets: Bucket[] }
interface AttributionTotal { requests: number; input: AttributionSide; output: AttributionSide; cached: number }

/** Which rounds a statistics view covers; see matches(). */
export interface UsageFilter {
  model?: string;
  provider?: string | null;
  start?: number;
  end?: number;
  activity?: UsageActivity;
  conversation?: string;
  assistant?: string;
  request?: UsageRequest;
  report?: boolean;
  zone?: string;
  group?: UsageGroup;
  sort?: 'requests' | 'input' | 'output' | 'cost';
  ascending?: boolean;
  page?: number;
}

function chatFilter(filter: UsageFilter) {
  const conditions: string[] = [];
  const params: string[] = [];
  if (filter.activity === 'assistant') conditions.push("c.kind = 'assistant'");
  if (filter.activity === 'chat') conditions.push("c.kind IS NOT 'assistant'");
  if (filter.conversation != null) { conditions.push('c.id = ?'); params.push(filter.conversation); }
  if (filter.assistant != null) { conditions.push("c.kind = 'assistant' AND coalesce(c.assistant_id, '') = ?"); params.push(filter.assistant); }
  return { sql: conditions.length ? ' AND ' + conditions.join(' AND ') : '', params };
}

function inRange(at: number | null, filter: UsageFilter) {
  return (filter.start == null || (at != null && at >= filter.start))
    && (filter.end == null || (at != null && at < filter.end));
}

function reportedCost(usage: StoredUsage | null) {
  const raw = usage?.cost ?? usage?.total_cost;
  return raw != null && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

function emptyAmount(): UsageAmount {
  return { requests: 0, priced: 0, input: 0, output: 0, cached: 0, cost: null };
}

function addAmount(target: UsageAmount, usage: StoredUsage | null) {
  target.requests++;
  target.input += inputTokens(usage) ?? 0;
  target.output += outputTokens(usage) ?? 0;
  target.cached += cacheReads(usage) ?? 0;
  const extra = unsplitTokens(usage);
  const picturesIn = imageInput(usage), picturesOut = imageOutput(usage);
  if (extra) target.unsplit = (target.unsplit ?? 0) + extra;
  if (picturesIn != null) target.imageInput = (target.imageInput ?? 0) + picturesIn;
  if (picturesOut != null) target.imageOutput = (target.imageOutput ?? 0) + picturesOut;
  const cost = reportedCost(usage);
  if (cost != null) { target.priced++; target.cost = (target.cost ?? 0) + cost; }
}

const dateFormat = (zone?: string) => new Intl.DateTimeFormat('sv-SE', { timeZone: zone ?? 'UTC', dateStyle: 'short' });


/** Adds one stored attribution snapshot (see harness/attribution.js) into a running total. */
function mergeAttribution(target: AttributionTotal | undefined, snapshot: Attribution | undefined): AttributionTotal | undefined {
  if (!snapshot || snapshot.version !== 1) return target;
  target ||= { requests: 0, input: { total: 0, reported: 0, buckets: [] }, output: { total: 0, reported: 0, buckets: [] }, cached: 0 };
  target.requests++;
  for (const side of ['input', 'output'] as const) {
    const value = snapshot[side];
    if (!value || !Array.isArray(value.buckets)) continue;
    if (typeof value.total === 'number' && Number.isFinite(value.total)) { target[side].total += value.total; target[side].reported++; }
    for (const b of value.buckets) {
      if (!b || typeof b.category !== 'string' || !Number.isFinite(b.tokens)) continue;
      let existing = target[side].buckets.find((x) => x.category === b.category && x.source === b.source && x.capability === b.capability);
      if (!existing) target[side].buckets.push(existing = { ...b, tokens: 0 });
      existing.tokens += b.tokens;
    }
  }
  target.cached += typeof snapshot.cached === 'number' && Number.isFinite(snapshot.cached) ? snapshot.cached : 0;
  return target;
}

/** Causes of a cache miss, most actionable first. */
export const MISS = { PREFIX: 'prefix', SWITCH: 'switch', EXPIRED: 'expired', STUB: 'stub', PROVIDER: 'provider' } as const;
export type Miss = (typeof MISS)[keyof typeof MISS];

/** The round a later one is judged against. */
interface PrevRound { input: number; provider: string | null; at: number | null }

// How long an entry outlives its last use on most providers. Longer TTLs exist
// (Anthropic's 1h, Gemini's explicit caches), so a gap past this is a likely
// expiry, not a certain one.
const CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * Why a round missed the cache, given the round before it in the same chat:
 * null for a hit or a round that can't be judged. A miss is less than half of
 * the previous request cached -- that request is what this one should have
 * found, and providers cache in blocks, so "less than all" is normal.
 * `prefix` is the fingerprint streamTurn() stores (see chat/llm.js).
 */
export function cacheMiss(round: { usage: StoredUsage; at: number | null }, prev: PrevRound | null): Miss | null {
  const { usage, at } = round;
  const prefix = usage.prefix;
  if (!prev || !prefix || prefix.previous == null || !tally([usage]).reported) return null;
  if ((cacheReads(usage) ?? 0) >= prev.input / 2) return null;
  if (prefix.matched < prefix.previous) return prefix.stubSwap ? MISS.STUB : MISS.PREFIX;
  if (usage.provider && prev.provider && usage.provider !== prev.provider) return MISS.SWITCH;
  if (at != null && prev.at != null && at - prev.at > CACHE_TTL_MS) return MISS.EXPIRED;
  return MISS.PROVIDER;
}

/**
 * What caching saved, from costs providers already report. Within one model on
 * one upstream, every round's input cost is fresh * full + cached * cacheRate
 * with the same two prices, so rounds at different cache ratios pin both down
 * (least squares). The fit is trusted only if it reproduces every round to 1%:
 * a tiered or changed price would not, and then nothing is claimed.
 * `rounds`: [{ fresh, cached, inputCost }]. Returns null when it can't tell.
 */
export function derivedCacheRates(rounds: { fresh: number; cached: number; inputCost: number }[]): { full: number; cache: number } | null {
  if (rounds.length < 2) return null;
  let ff = 0, fc = 0, cc = 0, fy = 0, cy = 0;
  for (const { fresh, cached, inputCost: y } of rounds) {
    ff += fresh * fresh; fc += fresh * cached; cc += cached * cached; fy += fresh * y; cy += cached * y;
  }
  const det = ff * cc - fc * fc;
  // All rounds at one cache ratio: the two prices can't be told apart.
  if (!(det > 1e-9 * ff * cc)) return null;
  const full = (fy * cc - fc * cy) / det;
  const cacheRate = (ff * cy - fc * fy) / det;
  if (!(full > 0) || cacheRate < -1e-12 || cacheRate >= full) return null;
  const fits = rounds.every(({ fresh, cached, inputCost }) =>
    Math.abs(fresh * full + cached * cacheRate - inputCost) <= 0.01 * inputCost + 1e-9);
  return fits ? { full, cache: Math.max(cacheRate, 0) } : null;
}

/**
 * Which rounds a statistics view covers: `model` alone is every upstream that
 * served it; `provider` narrows to one ('' is rounds with none on record).
 */
const matches = (filter: UsageFilter, model: string, provider: string | undefined) =>
  (!filter.model || model === filter.model)
  && (filter.provider == null || (provider ?? '') === filter.provider);

/** Every model seen, with the upstreams that served it, for the filter. */
function addTarget(targets: Map<string, Set<string>>, model: string, provider: string | undefined) {
  if (!targets.has(model)) targets.set(model, new Set());
  if (provider) targets.get(model)!.add(provider);
}
const listTargets = (targets: Map<string, Set<string>>) => [...targets].map(([model, providers]) => ({ model, providers: [...providers].sort() }))
  .sort((a, b) => a.model.localeCompare(b.model));

interface Tokens { in: number; out: number; cached: number }
interface ModelRollup extends Tokens { model: string; attribution?: AttributionTotal; requests?: number; cost?: number; pricedRounds?: number }
interface DayRollup extends Tokens { day: string; models: Map<string, ModelRollup>; cost?: number; pricedRounds?: number }
interface StatisticsRow {
  chat_id: string; seq: number; role: string; content: string | null; tool_calls_json: string | null;
  model: string | null; usage_json: string | null; created_at: number | null;
}
interface ModelStatistics extends Tokens { model: string; rounds: number; pricedRounds: number; cost: number }
interface AnswerTally { rounds: number; usageRounds: number; pricedRounds: number; cost: number; tokens: number; complete: boolean; excluded?: boolean; missingTokens?: boolean; missingPrice?: boolean }
interface PricedGroup {
  model: string; provider: string | null; cost: number; discount: number; discounted: number;
  rounds: { fresh: number; cached: number; inputCost: number; cost: number | null }[];
}

export class UsageStore {
  db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Usage of a request made for a chat that is not one of its turns. `kind`: AUX_KIND. */
  addAuxiliary(chatId: string, { kind, model, usage }: { kind: string; model?: string | null; usage?: Usage | null }): void {
    this.db.prepare('INSERT INTO aux_usage (chat_id, kind, model, usage_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(chatId, kind, model ?? null, JSON.stringify(usage ?? {}), Date.now());
  }

  /** Usage of one chat's auxiliary requests, oldest first. */
  auxiliaryFor(chatId: string): StoredUsage[] {
    return this.db.prepare('SELECT usage_json FROM aux_usage WHERE chat_id = ? ORDER BY id').all(chatId)
      .map((r) => (parseColumn(r.usage_json as string, 'object') ?? {}) as StoredUsage);
  }

  /**
   * Rolls up token usage across every assistant round that has it, bucketed
   * by local calendar day ('YYYY-MM-DD', via SQLite's julianday/strftime on
   * created_at) and by model. Buckets are computed in SQL rather than in JS
   * so a year of history doesn't have to be pulled across just to summarize
   * it. Field-name variance across providers (prompt_tokens vs input_tokens,
   * the several cache-token spellings) is normalized here the same way
   * transcript.js's tally() does client-side for a single round.
   *
   * Rows predating model/timestamp tracking have neither column set and land
   * in an 'unknown' day bucket instead of being dropped, so their tokens
   * still show up here the same way their cost already does in
   * usageStatistics() below.
   */
  rollup(userId: Scope, filter: UsageFilter = {}) {
    const s = scope(userId, 'c.user_id');
    const chats = chatFilter(filter);
    const date = filter.report ? dateFormat(filter.zone) : null;
    const rows = this.db.prepare(`
      SELECT CASE WHEN m.created_at IS NOT NULL
               THEN strftime('%Y-%m-%d', m.created_at / 1000, 'unixepoch')
               ELSE 'unknown' END AS day,
             m.model, m.usage_json, m.created_at, m.request
      FROM (SELECT chat_id, created_at, model, usage_json, 'reply' AS request FROM messages WHERE role = 'assistant'
            UNION ALL SELECT chat_id, created_at, model, usage_json, kind FROM aux_usage) m
      JOIN chats c ON c.id=m.chat_id
      WHERE m.usage_json IS NOT NULL AND ${s.sql}${chats.sql}
    `).all(...s.params, ...chats.params) as { day: string; model: string | null; usage_json: string; created_at: number | null; request: string }[];

    const byDay = new Map<string, DayRollup>();
    for (const row of rows) {
      // Loose on purpose, as below: the provider's report, read field by field.
      const u: any = parseColumn(row.usage_json, 'object');
      if (!u) continue;
      const inTok = inputTokens(u) ?? 0;
      const outTok = outputTokens(u) ?? 0;
      const cached = cacheReads(u) ?? 0;
      const model = row.model || u.model || 'unknown';
      if (!matches(filter, model, u.provider) || !inRange(row.created_at, filter) || (filter.request && row.request !== filter.request)) continue;
      if (date && row.created_at != null) row.day = date.format(row.created_at);

      const cost = u.cost != null && Number.isFinite(Number(u.cost)) ? Number(u.cost) : null;
      if (!byDay.has(row.day)) byDay.set(row.day, { day: row.day, in: 0, out: 0, cached: 0, models: new Map() });
      const d = byDay.get(row.day)!;
      d.in += inTok; d.out += outTok; d.cached += cached;

      if (!d.models.has(model)) d.models.set(model, { model, in: 0, out: 0, cached: 0 });
      const m = d.models.get(model)!;
      m.in += inTok; m.out += outTok; m.cached += cached;
      m.attribution = mergeAttribution(m.attribution, u.attribution);
      m.requests = (m.requests || 0) + 1;
      if (cost !== null) {
        d.cost = (d.cost || 0) + cost;
        m.cost = (m.cost || 0) + cost;
        d.pricedRounds = (d.pricedRounds || 0) + 1;
        m.pricedRounds = (m.pricedRounds || 0) + 1;
      }
    }

    return [...byDay.values()]
      .map((d) => ({ ...d, models: [...d.models.values()] }))
      .sort((a, b) => a.day.localeCompare(b.day));
  }

  report(userId: Scope, filter: UsageFilter): UsageReport {
    const s = scope(userId, 'c.user_id');
    const rows = this.db.prepare(`
      SELECT c.id, c.title, c.assistant_id, c.kind, a.def_json AS assistant_definition,
             m.created_at, m.model, m.usage_json, m.request
      FROM (SELECT chat_id, created_at, model, usage_json, seq, 'reply' AS request FROM messages WHERE role = 'assistant'
            UNION ALL SELECT chat_id, created_at, model, usage_json, NULL, kind FROM aux_usage) m
      JOIN chats c ON c.id = m.chat_id
      LEFT JOIN assistants a ON a.id = c.assistant_id AND (a.user_id IS c.user_id OR a.shared = 1)
      WHERE ${s.sql} AND (m.request != 'reply' OR c.fork_seq IS NULL OR m.seq > c.fork_seq OR m.usage_json IS NOT NULL)
    `).iterate(...s.params) as Iterable<{
      id: string; title: string; assistant_id: string | null; kind: string | null; assistant_definition: string | null;
      created_at: number | null; model: string | null; usage_json: string | null; request: UsageRequest;
    }>;
    const options = { conversation: new Map<string, string>(), assistant: new Map<string, string>(),
      model: new Map<string, string>(), provider: new Map<string, string>() };
    const total = emptyAmount();
    const background = emptyAmount();
    const images = { ...emptyAmount(), failed: 0, canceled: 0, reported: 0, hasInput: false, hasOutput: false };
    const groups = new Map<string, UsageBreakdown>();
    const timeline = new Map<string, UsageBreakdown>();
    const date = dateFormat(filter.zone);
    function add(map: Map<string, UsageBreakdown>, key: string, label: string, usage: StoredUsage | null) {
      let amount = map.get(key);
      if (!amount) { amount = { key, label, ...emptyAmount() }; map.set(key, amount); }
      addAmount(amount, usage);
      return amount;
    }
    for (const row of rows) {
      const usage = parseColumn(row.usage_json, 'object') as StoredUsage | null;
      const model = row.model || (typeof usage?.model === 'string' ? usage.model : 'unknown');
      const provider = typeof usage?.provider === 'string' ? usage.provider : '';
      const assistant = row.assistant_id ?? '';
      const activity = row.kind === 'assistant' ? 'assistant' : 'chat';
      const definition = parseColumn(row.assistant_definition, 'object');
      const assistantName = typeof definition?.name === 'string' ? definition.name : activity === 'assistant' ? row.title : 'Ordinary chats';
      const title = activity === 'assistant' ? assistantName : row.title;
      options.conversation.set(row.id, title);
      if (activity === 'assistant') options.assistant.set(assistant, assistantName);
      options.model.set(model, model);
      options.provider.set(provider, provider || 'Unknown provider');
      if (!matches(filter, model, provider) || !inRange(row.created_at, filter)
        || (filter.activity && filter.activity !== activity)
        || (filter.conversation != null && filter.conversation !== row.id)
        || (filter.assistant != null && (activity !== 'assistant' || filter.assistant !== assistant))
        || (filter.request && filter.request !== row.request)) continue;
      const day = row.created_at == null ? 'unknown' : date.format(row.created_at);
      const dimensions: Record<UsageGroup, [string, string]> = {
        conversation: [row.id, title], assistant: [assistant, assistantName],
        activity: [activity, activity === 'assistant' ? 'Assistants' : 'Ordinary chats'],
        model: [model, model], provider: [provider, provider || 'Unknown provider'],
        request: [row.request, row.request === 'reply' ? 'Conversation replies' : row.request === 'title' ? 'Titles' : row.request === 'edit_image' ? 'Image edits' : row.request === 'generate_image' ? 'Image generation' : 'Conversation summaries'],
        date: [day, day === 'unknown' ? 'Unknown date' : day]
      };
      addAmount(total, usage);
      if (row.request === 'generate_image' || row.request === 'edit_image') {
        addAmount(images, usage);
        if (hasImageUsage(usage)) images.reported++;
        images.hasInput ||= inputTokens(usage) != null;
        images.hasOutput ||= outputTokens(usage) != null;
        if (usage?.status === 'failed') images.failed++;
        if (usage?.status === 'canceled') images.canceled++;
      } else if (row.request !== 'reply') addAmount(background, usage);
      add(timeline, day, dimensions.date[1], usage);
      const group = filter.group ?? 'conversation';
      const item = add(groups, ...dimensions[group], usage);
      if (group === 'conversation') item.activity = activity;
    }
    const list = [...groups.values()];
    const sort = filter.sort ?? 'requests';
    list.sort((a, b) => (((a[sort] ?? -Infinity) - (b[sort] ?? -Infinity)) * (filter.ascending ? 1 : -1))
      || a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
    const offset = (filter.page ?? 0) * 25;
    const choices = Object.fromEntries(Object.entries(options).map(([field, values]) =>
      [field, [...values].map(([key, label]) => ({ key, label })).sort((a, b) => a.label.localeCompare(b.label))])) as UsageReport['choices'];
    return { total, background, ...(images.requests && { images }), timeline: [...timeline.values()].sort((a, b) => a.key.localeCompare(b.key)),
      breakdown: list.slice(offset, offset + 25), breakdownCount: list.length, choices };
  }

  statistics(userId: Scope, filter: UsageFilter = {}) {
    const s = scope(userId, 'c.user_id');
    const chats = chatFilter(filter);
    const rows = this.db.prepare(`SELECT m.chat_id,m.seq,m.role,m.content,m.tool_calls_json,m.model,m.usage_json,m.created_at
      FROM messages m JOIN chats c ON c.id=m.chat_id WHERE ${s.sql}${chats.sql} AND (NOT ? OR c.fork_seq IS NULL OR m.seq > c.fork_seq OR m.usage_json IS NOT NULL) ORDER BY m.chat_id,m.seq`).all(...s.params, ...chats.params, Number(Boolean(filter.report))) as unknown as StatisticsRow[];
    const models = new Map<string, ModelStatistics>();
    const tools = new Map<string, number>();
    const summary: Record<string, number> = { rounds: 0, pricedRounds: 0, reportedCost: 0, completedAnswers: 0,
      pricedAnswers: 0, answerCostTotal: 0, answerTokens: 0, tokenAnswers: 0, toolCalls: 0 };
    // Hit share counts only rounds whose provider reports cache figures: one
    // that reports nothing would otherwise read as a 0% hit and drag it down.
    const cache = { rounds: 0, input: 0, cached: 0, written: 0, saved: 0, savedRounds: 0, savedCost: 0,
      judged: 0, misses: Object.fromEntries(Object.values(MISS).map((k) => [k, 0])) as Record<Miss, number> };
    let prevRound: PrevRound | null = null;
    // Per model @ upstream, for derivedCacheRates().
    const priced = new Map<string, PricedGroup>();
    const targets = new Map<string, Set<string>>();
    let chatId: string | null = null;
    let answer: AnswerTally | null = null;
    const finishAnswer = () => {
      if (!answer) return;
      if (answer.complete && !answer.excluded) {
        summary.completedAnswers++;
        summary.answerRoundsTotal = (summary.answerRoundsTotal || 0) + answer.rounds;
        if (!answer.missingPrice && answer.rounds && answer.pricedRounds === answer.rounds) {
          summary.pricedAnswers++;
          summary.answerCostTotal += answer.cost;
        }
        if (!answer.missingTokens && answer.rounds && answer.usageRounds === answer.rounds) { summary.tokenAnswers++; summary.answerTokens += answer.tokens; }
      }
    };
    for (const row of rows) {
      if (row.chat_id !== chatId) { finishAnswer(); chatId = row.chat_id; answer = null; prevRound = null; }
      if (row.role === 'user') { finishAnswer(); answer = { rounds:0, usageRounds:0, pricedRounds:0, cost:0, tokens:0, complete:false }; continue; }
      if (row.role === 'tool' && row.usage_json && answer && !filter.request && !filter.model && filter.provider === undefined) {
        // Per-answer totals include the image calls made for that answer. They
        // are not chat rounds and never participate in cache comparisons.
        const receipt = parseColumn(row.usage_json, 'object');
        if (receipt?.imageRequest && inRange(row.created_at, filter)) {
          if (hasImageUsage(receipt)) answer.tokens += (inputTokens(receipt) ?? 0) + (outputTokens(receipt) ?? 0) + unsplitTokens(receipt);
          else answer.missingTokens = true;
          const cost = reportedCost(receipt);
          if (cost != null) answer.cost += cost;
          else answer.missingPrice = true;
        }
      }
      if (row.role !== 'assistant') continue;
      // Loose on purpose: usage is whatever the provider reported, read field by field below.
      const usage: any = parseColumn(row.usage_json, 'object') ?? null;
      const model = row.model || (typeof usage?.model === 'string' ? usage.model : 'unknown');
      addTarget(targets, model, usage?.provider);
      if (!matches(filter, model, usage?.provider) || !inRange(row.created_at, filter) || (filter.request && filter.request !== 'reply')) {
        if (answer && filter.report) answer.excluded = true;
        // Still the round the next one is judged against: a filtered-out
        // upstream in between is exactly what makes the next one a switch.
        if (usage) prevRound = { input: tally([usage]).in, provider: usage.provider ?? null, at: row.created_at };
        continue;
      }
      summary.rounds++;
      if (answer) answer.rounds++;
      if (!models.has(model)) models.set(model, { model, in:0, out:0, cached:0, rounds:0, pricedRounds:0, cost:0 });
      const m = models.get(model)!;
      m.rounds++;
      if (row.tool_calls_json) {
        const calls: any[] = parseColumn(row.tool_calls_json, 'array') ?? [];
        for (const call of calls) {
          const name = call?.function?.name;
          if (!name) continue;
          summary.toolCalls++;
          tools.set(name, (tools.get(name) || 0) + 1);
        }
      }
      if (usage) {
        const inTok = inputTokens(usage) ?? 0;
        const outTok = outputTokens(usage) ?? 0;
        const cached = cacheReads(usage) ?? 0;
        const costValue = usage.cost ?? usage.total_cost;
        const cost = costValue !== undefined && costValue !== null && Number.isFinite(Number(costValue)) ? Number(costValue) : null;
        m.in += inTok; m.out += outTok; m.cached += cached;
        const t = tally([usage]);
        if (t.reported) { cache.rounds++; cache.input += t.in; cache.cached += t.cached; cache.written += t.written; }
        if (t.reported && usage.prefix?.previous != null && prevRound) {
          cache.judged++;
          const miss = cacheMiss({ usage, at: row.created_at }, prevRound);
          if (miss) cache.misses[miss]++;
        }
        prevRound = { input: t.in, provider: usage.provider ?? null, at: row.created_at };
        const inputCost = Number(usage.cost_details?.upstream_inference_prompt_cost);
        const key = `${model}\u0000${usage.provider ?? ''}`;
        if (!priced.has(key)) priced.set(key, { model, provider: usage.provider ?? null, rounds: [], cost: 0, discount: 0, discounted: 0 });
        const g = priced.get(key)!;
        if (t.reported && Number.isFinite(inputCost) && inputCost > 0) g.rounds.push({ fresh: t.in - t.cached, cached: t.cached, inputCost, cost });
        if (usage.cache_discount != null && Number.isFinite(Number(usage.cache_discount))) { g.discounted++; g.discount += Number(usage.cache_discount); g.cost += cost ?? 0; }
        if (cost !== null) { m.cost += cost; m.pricedRounds++; summary.pricedRounds++; summary.reportedCost += cost; }
        if (answer) {
          if (inputTokens(usage) !== null && outputTokens(usage) !== null) answer.usageRounds++;
          answer.tokens += inTok + outTok;
          if (cost !== null) { answer.pricedRounds++; answer.cost += cost; }
        }
      }
      if (!row.tool_calls_json && String(row.content || '').trim()) {
        if (answer) answer.complete = true;
      }
    }
    finishAnswer();
    // A provider's own figure wins; otherwise derive it from what it charged.
    const rates: { model: string; provider: string | null; full: number; cache: number }[] = [];
    for (const g of priced.values()) {
      if (g.discounted) { cache.saved += g.discount; cache.savedCost += g.cost; cache.savedRounds += g.discounted; continue; }
      const r = derivedCacheRates(g.rounds);
      if (!r) continue;
      const cached = g.rounds.reduce((n, x) => n + x.cached, 0);
      cache.saved += cached * (r.full - r.cache);
      cache.savedCost += g.rounds.reduce((n, x) => n + (x.cost ?? 0), 0);
      cache.savedRounds += g.rounds.length;
      rates.push({ model: g.model, provider: g.provider, full: r.full, cache: r.cache });
    }
    // Kept out of rounds and answers: these are not turns, but they are spent.
    const aux = { requests: 0, pricedRequests: 0, cost: 0 };
    for (const row of this.db.prepare(`SELECT a.model, a.usage_json, a.created_at, a.kind FROM aux_usage a
      JOIN chats c ON c.id=a.chat_id WHERE ${s.sql}${chats.sql}`).all(...s.params, ...chats.params) as { model: string | null; usage_json: string; created_at: number | null; kind: UsageRequest }[]) {
      const usage: any = parseColumn(row.usage_json, 'object');
      if (!usage) continue;
      const model = row.model || usage.model || 'unknown';
      addTarget(targets, model, usage.provider);
      if (!matches(filter, model, usage.provider) || !inRange(row.created_at, filter) || (filter.request && filter.request !== row.kind)) continue;
      aux.requests++;
      const costValue = usage.cost ?? usage.total_cost;
      if (costValue != null && Number.isFinite(Number(costValue))) { aux.pricedRequests++; aux.cost += Number(costValue); }
    }
    return {
      targets: listTargets(targets),
      auxiliary: { requests: aux.requests, cost: aux.pricedRequests ? aux.cost : null },
      cache: {
        reportedRounds: cache.rounds,
        input: cache.input,
        cached: cache.cached,
        written: cache.written,
        hitShare: cache.input ? cache.cached / cache.input : null,
        saved: cache.savedRounds ? cache.saved : null,
        // Share of what those rounds would have cost uncached.
        savedShare: cache.savedRounds && cache.saved + cache.savedCost > 0 ? cache.saved / (cache.saved + cache.savedCost) : null,
        rates,
        savedRounds: cache.savedRounds,
        // Rounds with a previous request to compare against; the rest (a
        // chat's first round, the first after a restart, old rows) are unknown.
        judged: cache.judged,
        misses: cache.misses
      },
      rounds: summary.rounds,
      pricedRounds: summary.pricedRounds,
      unpricedRounds: summary.rounds - summary.pricedRounds,
      reportedCost: summary.pricedRounds ? summary.reportedCost : null,
      averageRoundCost: summary.pricedRounds ? summary.reportedCost / summary.pricedRounds : null,
      completedAnswers: summary.completedAnswers,
      pricedAnswers: summary.pricedAnswers,
      averageAnswerCost: summary.pricedAnswers ? summary.answerCostTotal / summary.pricedAnswers : null,
      averageAnswerTokens: summary.tokenAnswers ? summary.answerTokens / summary.tokenAnswers : null,
      averageRoundsPerAnswer: summary.completedAnswers ? summary.answerRoundsTotal / summary.completedAnswers : null,
      toolCalls: summary.toolCalls,
      models: [...models.values()].map((m) => ({ ...m, cost: m.pricedRounds ? m.cost : null }))
        .sort((a,b) => b.in + b.out - a.in - a.out),
      tools: [...tools.entries()].map(([name, calls]) => ({ name, calls }))
        .sort((a, b) => b.calls - a.calls)
    };
  }
}
