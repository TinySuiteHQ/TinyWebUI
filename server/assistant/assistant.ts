/**
 * Assistants: personas a person talks to, each in one messenger thread of
 * their own (chats.kind = 'assistant', chats.assistant_id). A thread works like
 * any chat (the same tools, the same agent loop), with these differences, all
 * decided here from the assistant's definition (shared/assistant.ts):
 *
 *  - Its persona is added to the system prompt (personaPrompt): Tiny's
 *    built-in one, or the messenger frame and the assistant's own prompt.
 *  - It may use only the tools its definition names, out of what the person
 *    may (toolAllowed); the harness's own tools always stay.
 *  - Its approval preset decides before the workspace's rule does
 *    (approvalPolicy); 'browse' is Tiny's: it browses freely but asks before
 *    it types anything into a page.
 *  - With its own memory it reaches per-person servers as an identity of its
 *    own (the hub's principal, suffixed with the assistant's id).
 *  - After the work, one more request without tools turns the full answer
 *    into the short message the person reads (replyInstruction, llm.ts).
 *  - A daily check-in, an ordinary automation in the thread, brings the person
 *    something only when there is something worth bringing; otherwise it
 *    answers NOTHING_TODAY and stays out of sight.
 */
import {
  ASSISTANT_KIND, ASSISTANT_NAME, DEFAULT_ASSISTANT_PROMPT, REACTIONS, NOTHING_TODAY, CORE_TOOLS, TINY_ID, isReaction, messengerFrame,
  DEFAULT_CHAT_SEARCH, threadSearchAs, type ApprovalPreset, type AssistantDef, type ChatSearch, type MemoryMode
} from '../../shared/assistant.ts';
import { validateSchedule } from '../automations/automation.ts';
import { mergeDefinition } from './definition.ts';
import type { Store } from '../store/index.ts';
import type { ChatRow } from '../store/chats.ts';
import { AUTOMATION_SOURCE } from '../store/automations.ts';
import type { Assistant } from '../store/assistants.ts';
import type { ToolFacts } from '../config/approval.ts';
import type { Scope } from '../store/scope.ts';
import type { ToolArgs, ToolContext, ToolDef } from '../tools/types.ts';

export { ASSISTANT_KIND, TINY_ID };
export const REACT = 'react';

/** Who Tiny is in their chat: the deployment's own persona, or the built-in one. */
export const assistantPrompt = (cfg: { assistantPrompt?: string }) => cfg.assistantPrompt?.trim() || DEFAULT_ASSISTANT_PROMPT;

/** What a check-in run carries out. Each run sees only this and its previous result. */
export function dailyPrompt(name: string, focus = ''): string {
  return [
    `Daily check-in for the user, from ${name}, their assistant.`,
    '',
    focus.trim()
      ? `What to look for: ${focus.trim()}\n\nFirst learn what they care about right now: recall what you remember about them with your memory tools, and search_chats for what they have asked about recently (whichever of these you have). Then look for something new and specific about it. Browse to check it.`
      : [
        'Find one thing genuinely worth telling them today. First learn what they care about right now:',
        'recall what you remember about them with your memory tools (their interests, plans, what they',
        'track), then search_chats for what they have asked about and worked on recently, whichever of',
        'these you have. Then look on the web for something new and specific about those interests: a release, a price drop, news, an',
        'event, an answer to something they were stuck on. Browse to check it.'
      ].join('\n'),
    '',
    'If you found something, write it as a short message to them (one to three sentences, with the',
    'link), the way a friend would text it. Do not repeat what the previous check-in already told',
    'them (its result is below, if there was one).',
    '',
    `If nothing is clearly worth their attention, answer with exactly ${NOTHING_TODAY} and nothing else.`,
    'Saying nothing is better than saying something dull.'
  ].join('\n');
}
export const DAILY_PROMPT = dailyPrompt(ASSISTANT_NAME);

/**
 * The last request of an assistant turn, without tools: the work is done and
 * above it, and this asks for the message the person will actually read. With
 * progress updates on, what it said while working was shown too, as messages
 * of their own, so it is told not to say them again.
 */
export const replyInstruction = (progress: boolean) => [
  progress
    ? '[Now write the message the user will read. They see only this and any short messages you sent while working, not your work above; do not repeat those messages.'
    : '[Now write the message the user will read. They see only this, not your work above.',
  'Text it like a message to a friend: usually one to three short sentences, plain words, no',
  'headings, no bullet lists unless they asked for a list, no em dashes (—). Keep links, key facts and numbers, and',
  'name any file you made. Do not describe your process or repeat their question.]'
].join(' ');

/** Long enough, or shaped enough (headings, lists, tables), to read as a report rather than a message. */
const MESSAGE_MAX = 400;
const REPORT_SHAPE = /^\s*(#{1,6}\s|[-*+]\s|\d+\.\s|\|)/m;

/**
 * True when the turn's work needs turning into a message: the draft reads
 * like a report. A draft that already reads like a text is the message, even
 * after tools (a memory recall before "not much, you?" is the common case):
 * asking again would only say it twice.
 */
export function needsReply(draft: string, usedTools: boolean): boolean {
  const text = draft.trim();
  if (!text || text === NOTHING_TODAY) return false;
  if (text.length > 600 || REPORT_SHAPE.test(text)) return true;
  return usedTools && text.length > MESSAGE_MAX;
}

const FREE = new Set(['search', 'scrape_urls', 'get_current_datetime', 'browser_navigate']);
// Moving around a page runs; select and press ask with type, since each
// enters something (Enter in a form submits it).
const BROWSE = new Set(['look', 'click', 'hover', 'scroll', 'back', 'forward', 'wait_for', 'tabs', 'close']);

/**
 * The assistant's own approval rule, over the deployment's: reading and
 * browsing run, typing into a page asks. A tool is matched by its own name
 * after the server prefix (tinysearch__browser_act -> browser_act), so it
 * holds whatever the search server is called. Anything else: null, the
 * deployment's policy decides.
 */
export function assistantApproval(name: string, args: ToolArgs | undefined): 'ask' | 'auto' | null {
  const tool = name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : name;
  if (FREE.has(tool)) return 'auto';
  if (tool === 'browser_act') return BROWSE.has(String(args?.action ?? '')) ? 'auto' : 'ask';
  return null;
}

export function reactToolDef(): ToolDef {
  return {
    type: 'function',
    function: {
      name: REACT,
      description: `React to the user's latest message with an emoji, the way people react in a messenger. One of: ${REACTIONS.join(' ')}. Reacting again replaces the reaction.`,
      parameters: {
        type: 'object',
        properties: { emoji: { type: 'string', enum: [...REACTIONS] } },
        required: ['emoji']
      }
    }
  };
}

export function callReact(args: ToolArgs, { store, chatId, onReact }: Pick<ToolContext, 'chatId'> & {
  store: Store; onReact: (seq: number, emoji: string) => void;
}): string {
  if (!isReaction(args?.emoji)) return `Error: emoji must be one of ${REACTIONS.join(' ')}.`;
  const seq = store.messages.latestUserSeq(chatId);
  if (seq == null || !store.messages.setReaction(chatId, seq, 'assistant', args.emoji)) return 'Error: there is no message of the user\'s to react to.';
  onReact(seq, args.emoji);
  return `Reacted ${args.emoji}.`;
}

/* ---------- one assistant, resolved for a run ---------- */

/** The part of the config an assistant falls back to (assistant* keys: the workspace's defaults). */
export interface AssistantDefaults {
  assistantModel?: string; assistantPrompt?: string; assistantReplyPass?: boolean;
  assistantNoEmDashes?: boolean; assistantScreenshots?: boolean; assistantCheckIn?: string;
}

/** What a run needs to know about the assistant whose thread it is in. */
export interface ResolvedAssistant {
  id: string;
  name: string;
  /** The model it always answers with, or null for the person's pick. */
  model: string | null;
  prompt: string;
  tools: string[] | null;
  approval: ApprovalPreset;
  memory: MemoryMode;
  chatSearch: ChatSearch;
  replyPass: boolean;
  plain: boolean;
  screenshots: boolean;
}

const isTiny = (a: Assistant) => a.builtin === TINY_ID;

/**
 * Who the assistant is, for the system prompt. Tiny is its built-in persona
 * (or the workspace's assistantPrompt), unless its own row was given one;
 * any other assistant is the messenger frame and its own words.
 */
export function personaPrompt(a: Assistant, cfg: AssistantDefaults): string {
  const own = a.def.prompt?.trim();
  if (isTiny(a)) return own || assistantPrompt(cfg);
  return [messengerFrame(a.def.name), `Who you are:\n${own || `${a.def.name}, a helpful assistant.`}`].join('\n\n');
}

export function resolveAssistant(a: Assistant, cfg: AssistantDefaults): ResolvedAssistant {
  const d = a.def;
  const or = (own: boolean | null | undefined, workspace: boolean | undefined) => (typeof own === 'boolean' ? own : workspace !== false);
  return {
    id: a.id,
    name: d.name,
    model: d.model || cfg.assistantModel || null,
    prompt: personaPrompt(a, cfg),
    tools: d.tools ?? null,
    approval: d.approval ?? (isTiny(a) ? 'browse' : 'workspace'),
    memory: d.memory ?? 'shared',
    chatSearch: { ...DEFAULT_CHAT_SEARCH, ...d.chatSearch },
    replyPass: or(d.replyPass, cfg.assistantReplyPass),
    plain: or(d.noEmDashes, cfg.assistantNoEmDashes),
    screenshots: or(d.screenshots, cfg.assistantScreenshots)
  };
}

/**
 * Whether an assistant may be offered a tool. `serverOf` names the MCP server
 * a tool comes from (null for a built-in), so a server's name allows all of
 * its tools. The harness's own tools always pass.
 */
export function toolAllowed(list: string[] | null, name: string, serverOf: (name: string) => string | null): boolean {
  if (!list) return true;
  if ((CORE_TOOLS as readonly string[]).includes(name)) return true;
  if (list.includes(name)) return true;
  const server = serverOf(name);
  return server != null && list.includes(server);
}

/**
 * An approval preset as a rule over the workspace's: 'ask' or 'auto' decides,
 * null defers to the workspace. A built-in tool always defers: whether it
 * asks is the harness's (approval.ts), so manage_mcp still asks under 'never'.
 */
export function approvalPolicy(preset: ApprovalPreset, hub: ToolFacts): ((name: string, args: ToolArgs) => 'ask' | 'auto' | null) | null {
  if (preset === 'workspace') return null;
  if (preset === 'browse') return assistantApproval;
  return (name, args) => {
    if (hub.isLocal?.(name)) return null;
    if (preset === 'never') return 'auto';
    if (preset === 'ask-all') return 'ask';
    return hub.isReadOnly?.(name, args) ? 'auto' : 'ask';
  };
}

/**
 * When and what an assistant's daily check-in looks for: its own, or for
 * Tiny the workspace's time (assistantCheckIn) when its row sets none.
 */
export function checkInOf(a: Assistant, cfg: AssistantDefaults): { cron: string; prompt: string } | null {
  let time: string | undefined;
  let focus = '';
  if (a.def.checkIn === undefined && isTiny(a)) time = cfg.assistantCheckIn ?? '09:00';
  else if (a.def.checkIn) { time = a.def.checkIn.time; focus = a.def.checkIn.prompt ?? ''; }
  const at = /^(\d{2}):(\d{2})$/.exec(time ?? '');
  if (!at) return null;
  return { cron: `${Number(at[2])} ${Number(at[1])} * * *`, prompt: dailyPrompt(a.def.name, focus) };
}

/** The thread's daily check-in, as the ordinary automation it is from then on. */
function createCheckIn(store: Store, chat: ChatRow, daily: { cron: string; prompt: string }, timezone: string | undefined) {
  store.automations.create({ name: 'Daily check-in', prompt: daily.prompt, ...schedule(daily.cron, timezone), chatId: chat.id, source: AUTOMATION_SOURCE.ASSISTANT }, chat.user_id);
}

function schedule(cron: string, timezone: string | undefined) {
  try { return validateSchedule(cron, timezone || 'UTC'); }
  catch { return validateSchedule(cron, 'UTC'); }
}

/**
 * A person's thread with an assistant, made on first use with the
 * assistant's daily check-in (in their timezone) when they may have
 * automations. The check-in is an ordinary automation from then on: paused,
 * moved or deleted in Settings.
 */
export function ensureThread(store: Store, a: Assistant, userId: Scope, { timezone, automations, cfg = {} }: { timezone?: string; automations: boolean; cfg?: AssistantDefaults }) {
  const { chat, created } = store.chats.threadFor(a.id, a.def.name, userId, threadSearchAs(a.def));
  const daily = checkInOf(a, cfg);
  if (created && automations && daily) {
    createCheckIn(store, chat, daily, timezone);
  }
  return chat;
}

/**
 * After an assistant's check-in changed: the editor's own thread follows (its
 * check-in moved, made or removed). Other people's threads keep theirs: each
 * is an automation of their own, which they may have changed.
 */
export function syncCheckIn(store: Store, a: Assistant, userId: Scope, { timezone, automations, cfg = {} }: { timezone?: string; automations: boolean; cfg?: AssistantDefaults }): void {
  const chat = store.chats.findThread(a.id, userId);
  if (!chat) return;
  const daily = checkInOf(a, cfg);
  const current = store.automations.list(chat.user_id).find((x) => x.chatId === chat.id && x.source === AUTOMATION_SOURCE.ASSISTANT);
  if (!daily) { if (current) store.automations.delete(current.id, chat.user_id); return; }
  if (current) {
    const next = schedule(daily.cron, current.timezone);
    store.automations.update(current.id, { prompt: daily.prompt, cron: next.cron, nextRunAt: next.nextRunAt }, chat.user_id);
  } else if (automations) {
    createCheckIn(store, chat, daily, timezone);
  }
}

/**
 * A checked PATCH applied: the definition saved, and when the check-in
 * changed, the editor's own thread follows (syncCheckIn). The caller re-arms
 * the scheduler when `checkInChanged`.
 */
export function updateAssistant(store: Store, a: Assistant, patch: Partial<AssistantDef>, userId: Scope,
  opts: { timezone?: string; automations: boolean; cfg?: AssistantDefaults }): { saved: Assistant; checkInChanged: boolean } {
  const saved = store.assistants.update(a.id, mergeDefinition(a.def, patch))!;
  const checkInChanged = 'checkIn' in patch;
  if (checkInChanged) syncCheckIn(store, saved, userId, opts);
  return { saved, checkInChanged };
}

/*
 * Tiny never writes em dashes: the prompt asks, and this makes sure. A dash
 * that opens or ends a line goes; one between words becomes a comma.
 */
const DASH_AT_LINE_START = /(^|\n)[ \t]*—[ \t]*/g;
const DASH_AT_LINE_END = /[ \t]*—[ \t]*(?=\n|$)/g;
const DASH_BETWEEN = /[ \t]*—[ \t]*/g;

export function noEmDash(text: string): string {
  return text.replace(DASH_AT_LINE_START, '$1').replace(DASH_AT_LINE_END, '').replace(DASH_BETWEEN, ', ');
}

/**
 * noEmDash over a stream: what it sends, joined, is noEmDash of the whole.
 * A run of spaces and dashes at the end of what has arrived is held back
 * until the next delta says how it ends, so a dash split across two deltas
 * (" " then "— ") is still one comma.
 */
export function emDashFilter() {
  let all = '';
  let sent = '';
  const send = (upTo: string) => {
    const clean = noEmDash(upTo);
    const out = clean.slice(sent.length);
    sent = clean;
    return out;
  };
  return {
    push(delta: string): string {
      all += delta;
      return send(all.replace(/[ \t—]*$/, ''));
    },
    flush(): string { return send(all); }
  };
}
