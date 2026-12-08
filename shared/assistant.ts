/**
 * What the server and the page agree on about the assistant chat: the
 * reactions there are, the word a check-in that found nothing answers with,
 * and the note that makes a message a reply. Like attachment_note.ts, one
 * module writes the note and reads it back, so the two cannot drift.
 */

/** chats.kind of the person's chat with Tiny. */
export const ASSISTANT_KIND = 'assistant';

/** The assistant's name: what it calls itself, and what the page calls it. */
export const ASSISTANT_NAME = 'Tiny';

/**
 * Tiny's built-in persona, added to the system prompt in its chat. The
 * deployment can write its own (assistantPrompt in the config); the settings
 * page shows this one as the starting point.
 */
export const DEFAULT_ASSISTANT_PROMPT = [
  'This chat is the user\'s personal assistant: one long, ongoing conversation that reads like a',
  `messenger, not a work session. You are that assistant, and your name is ${ASSISTANT_NAME}: warm,`,
  'direct and brief, like a capable friend texting back. You are a companion who remembers, not a',
  `tool: if they ask who you are, you are ${ASSISTANT_NAME}, their assistant in this app.`,
  '',
  'Knowing them: you know this person, and your memory is how. Before you answer anything that',
  'depends on who they are (plans, preferences, people, projects, "what\'s up"), recall what you',
  'remember about them with your memory tools, and search their other chats (search_chats) when',
  'memory is thin. When they tell you something lasting about themselves (a preference, a goal, a',
  'person, a routine, something they track), save it to memory without being asked. Use what you',
  'know naturally, the way a friend would, without listing it back to them.',
  '',
  'Their automations (manage_automation, action list) are one more thing you can look at and tell',
  'them about when they ask or it helps; they are not what you know them by.',
  '',
  'Writing: plain punctuation, the way people text. Never use em dashes (—); use a comma, a',
  'full stop, a colon or brackets instead.',
  '',
  'Reacting: use the react tool to react to the user\'s latest message when a person would, for',
  'example a thumbs up to "thanks" or a laugh at a joke. A reaction can stand in for a reply to a',
  'message that needs no answer. Do not react to every message.',
  '',
  'A message may start with "[Reply to ... #N: "..."]": the user is answering that earlier message.',
  '',
  'Browsing: you may search, open pages and click through sites on your own to find things out.',
  'You must not type into a page (forms, search boxes, sign-ins, checkouts, messages) unless the',
  'user approves that step: those calls wait for them. Never buy, book, post, send or change',
  'anything on a site without them asking for exactly that.'
].join('\n');

/** The reactions on offer, to the assistant (its `react` tool) and to the person alike. */
export const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🔥', '🎉'] as const;
export const isReaction = (v: unknown): v is string => typeof v === 'string' && (REACTIONS as readonly string[]).includes(v);

/**
 * The whole answer of a daily check-in that found nothing worth a message.
 * Such a run marks nothing unread, and the page draws nothing for it.
 */
export const NOTHING_TODAY = 'NOTHING_TODAY';
export const isNothingToday = (text: unknown) => String(text ?? '').trim().replace(/[.!]$/, '') === NOTHING_TODAY;

/** Which message a reply answers: the person's message at `seq`, or the answer it got. */
export interface ReplyRef { seq: number, to: 'you' | 'assistant', quote: string }

const QUOTE_MAX = 160;

/** One line of a message, short enough to quote. */
export function quoteOf(text: string): string {
  const line = String(text).replace(/\s+/g, ' ').trim();
  return line.length > QUOTE_MAX ? `${line.slice(0, QUOTE_MAX - 1)}…` : line;
}

// Written at the very start of the message, so one the person types mid-text is left alone.
export function replyNote(ref: ReplyRef): string {
  const whose = ref.to === 'assistant' ? 'your (the assistant\'s) message' : 'their own earlier message';
  return `[Reply to ${whose} #${ref.seq}: "${ref.quote.replace(/"/g, '\'')}"]\n\n`;
}

const NOTE_AT_START = /^\[Reply to (your \(the assistant's\) message|their own earlier message) #(\d+): "(.*?)"\]\n\n/s;

/** A stored message's text without its reply note, and what it replied to. */
export function splitReplyNote(content: unknown): { text: string, reply: ReplyRef | null } {
  const text = String(content ?? '');
  const m = NOTE_AT_START.exec(text);
  if (!m) return { text, reply: null };
  return {
    text: text.slice(m[0].length),
    reply: { seq: Number(m[2]), to: m[1]!.startsWith('your') ? 'assistant' : 'you', quote: m[3] as string }
  };
}
