/**
 * The assistant: one chat per person (chats.kind = 'assistant') that reads
 * like messaging someone. It works like any chat -- the same tools, the same
 * agent loop -- with four differences, all here:
 *
 *  - Its persona is added to the system prompt (assistantPrompt: the
 *    config's assistantPrompt, or DEFAULT_ASSISTANT_PROMPT).
 *  - After the work, one more request without tools turns the full answer
 *    into the short message the person reads (REPLY_INSTRUCTION, llm.ts).
 *    The long answer stays in the turn's activity, folded away.
 *  - It browses freely but asks before it types anything into a page
 *    (assistantApproval); in a check-in nobody is there to ask, so it
 *    suggests the step instead.
 *  - A daily check-in, an ordinary automation in this chat, brings the person
 *    something only when there is something worth bringing; otherwise it
 *    answers NOTHING_TODAY and stays out of sight.
 */
import { ASSISTANT_KIND, ASSISTANT_NAME, DEFAULT_ASSISTANT_PROMPT, REACTIONS, NOTHING_TODAY, isReaction } from '../../shared/assistant.ts';
import { validateSchedule } from '../automations/automation.ts';
import type { Store } from '../store/index.ts';
import type { Scope } from '../store/scope.ts';
import type { ToolArgs, ToolContext, ToolDef } from '../tools/types.ts';

export { ASSISTANT_KIND };
export const REACT = 'react';

/** Who Tiny is in their chat: the deployment's own persona, or the built-in one. */
export const assistantPrompt = (cfg: { assistantPrompt?: string }) => cfg.assistantPrompt?.trim() || DEFAULT_ASSISTANT_PROMPT;

/** What a check-in run carries out. Each run sees only this and its previous result. */
export const DAILY_PROMPT = [
  `Daily check-in for the user, from ${ASSISTANT_NAME}, their assistant.`,
  '',
  'Find one thing genuinely worth telling them today. First learn what they care about right now:',
  'recall what you remember about them with your memory tools (their interests, plans, what they',
  'track), then search_chats for what they have asked about and worked on recently. Then look on',
  'the web for something new and specific about those interests: a release, a price drop, news, an',
  'event, an answer to something they were stuck on. Browse to check it.',
  '',
  'If you found something, write it as a short message to them (one to three sentences, with the',
  'link), the way a friend would text it. Do not repeat what the previous check-in already told',
  'them (its result is below, if there was one).',
  '',
  `If nothing is clearly worth their attention, answer with exactly ${NOTHING_TODAY} and nothing else.`,
  'Saying nothing is better than saying something dull.'
].join('\n');

/**
 * The last request of an assistant turn, without tools: the work is done and
 * above it, and this asks for the message the person will actually read.
 */
export const REPLY_INSTRUCTION = [
  '[Now write the message the user will read. They see only this, not your work above.',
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
const BROWSE = new Set(['look', 'click', 'wait_for', 'tabs', 'close']);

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

/**
 * The person's assistant chat, made on first use with its daily check-in
 * (at `checkIn`, HH:MM in their timezone; '' for none) when they may have
 * automations. The check-in is an ordinary automation from then on: paused,
 * moved or deleted in Settings.
 */
export function ensureAssistant(store: Store, userId: Scope, { timezone, automations, checkIn = '09:00' }: { timezone?: string; automations: boolean; checkIn?: string }) {
  const { chat, created } = store.chats.assistantFor(userId);
  const at = /^(\d{2}):(\d{2})$/.exec(checkIn);
  if (created && automations && at) {
    const cron = `${Number(at[2])} ${Number(at[1])} * * *`;
    let schedule;
    try { schedule = validateSchedule(cron, timezone || 'UTC'); }
    catch { schedule = validateSchedule(cron, 'UTC'); }
    store.automations.create({ name: 'Daily check-in', prompt: DAILY_PROMPT, ...schedule, chatId: chat.id, source: 'assistant' }, chat.user_id);
  }
  return chat;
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
