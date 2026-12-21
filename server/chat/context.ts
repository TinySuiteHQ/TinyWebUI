/**
 * How full a chat's context is, for the composer's context meter: the request
 * its next turn would send, built the way runChat builds it (the same window,
 * stubs, system prompt and tools), and weighed by attribution.ts. Read-only:
 * it never compacts or moves the window, which a turn decides when it starts.
 */
import { attributeRequest, type Bucket } from '../harness/attribution.ts';
import { buildBody } from '../harness/provider.ts';
import { parseColumn, type Store } from '../store/index.ts';
import { calibration, windowRows } from './compact.ts';
import { systemPartsFor, toolOwner, wireHistory, withSystemParts } from './llm.ts';
import type { Config } from '../config/config.ts';
import type { McpHub } from '../mcp.ts';
import type { ToolDef } from '../harness/types.ts';
import type { ContextPart, ContextPartKind } from '../../shared/api.ts';

const KIND: Record<string, ContextPartKind> = {
  operator: 'system', harness: 'system', mcp_instructions: 'system', system_other: 'system',
  checkpoint: 'summary',
  tool_results: 'results',
  tool_schemas: 'tools'
  // Everything else a message carries (its text, tool calls, reasoning, images) is the conversation.
};

/** Buckets grouped into the meter's parts, the conversation first, then tool definitions by size. */
export function contextParts(buckets: Bucket[], scale = 1): ContextPart[] {
  const parts = new Map<string, ContextPart>();
  for (const b of buckets) {
    const kind = KIND[b.category] ?? 'messages';
    const server = kind === 'tools' && b.capability && b.capability !== 'built-ins' ? b.capability : null;
    const key = `${kind}|${server ?? ''}`;
    const part = parts.get(key) ?? { kind, server, tokens: 0 };
    part.tokens += b.tokens;
    parts.set(key, part);
  }
  const order: ContextPartKind[] = ['messages', 'results', 'summary', 'system', 'tools'];
  return [...parts.values()]
    .map((p) => ({ ...p, tokens: Math.round(p.tokens * scale) }))
    .filter((p) => p.tokens > 0)
    .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || b.tokens - a.tokens);
}

/**
 * The request a turn on `chatId` would send now, before the new message,
 * weighed. `cfg` and `tools` are the turn's own (runs.ts resolves them), so
 * the model's prompt, the person's instructions and an assistant's tools all
 * count. A chat not started yet (null) is its system prompt and tools alone.
 */
export function previewContext({ cfg, chatId, store, tools, hub }:
  { cfg: Config; chatId: string | null; store: Store; tools: ToolDef[]; hub: McpHub | null }): { parts: ContextPart[]; calibrated: boolean } {
  const chat = chatId ? store.chats.byId(chatId) : null;
  // As runChat reads it for an ordinary turn: a checkpoint written under an
  // automation's boundary summarises what this chat's turns do not see.
  const cp = chat ? parseColumn(chat.checkpoint_json, 'object') : null;
  const summary = cp && typeof cp.summary === 'string' && cp.scopeStart === null ? cp.summary : null;
  const rows = chat ? windowRows(store.messages.list(chat.id), chat.window_seq, { summarized: Boolean(summary) }) : [];

  const systemParts = systemPartsFor({ cfg, tools, hub, summary });
  const { working, epochIndex } = wireHistory(rows, chat?.boundary_seq ?? -1);
  const body = buildBody(withSystemParts(cfg, systemParts), { turn: working, tools, lastCall: false, epochIndex, chatId: chatId ?? undefined }, new Set());
  const { buckets } = attributeRequest(body, { systemParts, owner: toolOwner(hub) });
  const scale = calibration(rows);
  return { parts: contextParts(buckets, scale ?? 1), calibrated: scale != null };
}
