/**
 * What the server and the page agree on about assistants: the definition an
 * assistant is made from (a persona with its own prompt, tools, approval,
 * memory and face), the reactions there are, the word a check-in that found
 * nothing answers with, and the note that makes a message a reply. Like
 * attachment_note.ts, one module writes the note and reads it back, so the
 * two cannot drift.
 */

import type { AssistantModelSettings } from './settings.ts';
export type { AssistantModelSettings };

/** chats.kind of a person's thread with an assistant (one per assistant per person). */
export const ASSISTANT_KIND = 'assistant';

/** The built-in assistant's name, and its row id in the assistants table. */
export const ASSISTANT_NAME = 'Tiny';
export const TINY_ID = 'tiny';

/** The face an assistant shows: the Tiny bunny, an emoji or a small picture, on a colour from the palette or one of the person's own. */
export const AVATAR_KINDS = ['tiny', 'emoji', 'image'] as const;
export type AvatarKind = typeof AVATAR_KINDS[number];
/** Named, not hex: each is a CSS token (--persona-<name>), so a theme can retune them. */
export const AVATAR_COLORS = ['slate', 'blue', 'teal', 'green', 'amber', 'orange', 'rose', 'violet'] as const;
/** A colour of the person's own, as a colour input gives it. Kept as it is under every theme. */
export type CustomColor = `#${string}`;
export const isCustomColor = (v: unknown): v is CustomColor => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
export type AvatarColor = typeof AVATAR_COLORS[number] | CustomColor;
export interface AssistantAvatar {
  kind: AvatarKind;
  color?: AvatarColor;
  /** kind 'emoji': one emoji. */
  emoji?: string;
  /** kind 'image': a data: URL (png, jpeg or webp), small enough to ride in the listing. */
  image?: string;
}

/**
 * Which of an assistant's tool calls wait for the person, over the workspace's rule:
 *  - ask-writes  anything not declared read-only asks
 *  - ask-all     every tool call asks
 *  - workspace   the workspace's own rule, unchanged
 *  - never       nothing asks (only someone who may change the workspace can choose it)
 */
export const APPROVAL_PRESETS = ['ask-writes', 'ask-all', 'workspace', 'never'] as const;
export type ApprovalPreset = typeof APPROVAL_PRESETS[number];
/** A preset that is gone: it knew one search server's tools by name. Definitions saved or exported with it follow the workspace. */
export const RETIRED_APPROVAL = 'browse';

/**
 * shared: the assistant knows what the person's other assistants know (one
 * identity on per-person servers such as TinyContext's memory). own: it
 * connects to them as an identity of its own, so it remembers apart. none: it
 * is not offered the memory servers' tools at all.
 */
export const MEMORY_MODES = ['shared', 'own', 'none'] as const;
export type MemoryMode = typeof MEMORY_MODES[number];

/**
 * chats.search_as: who may find a conversation with search_chats (or read what
 * its automations wrote). chat: whoever may search ordinary chats; assistant:
 * whoever may search assistants' conversations; none: nobody. It limits
 * models; the person's own search in the sidebar finds everything.
 */
export const SEARCH_AS = { CHAT: 'chat', ASSISTANT: 'assistant', NONE: 'none' } as const;
export type SearchAs = typeof SEARCH_AS[keyof typeof SEARCH_AS];

/** What an assistant may look for in the person's other conversations. */
export interface ChatSearch {
  /** Their ordinary chats. */
  chats: boolean;
  /** Their conversations with other assistants, where those allow it (searchable). */
  assistants: boolean;
}
export const DEFAULT_CHAT_SEARCH: ChatSearch = { chats: true, assistants: false };
/** How a thread with an assistant can be found, from its definition. */
export const threadSearchAs = (def: { searchable?: boolean }): SearchAs => (def.searchable === true ? SEARCH_AS.ASSISTANT : SEARCH_AS.NONE);

/**
 * An assistant, as it is stored, sent and written to a file. Every field but
 * the name is optional; what is left out falls back to the workspace's
 * assistant defaults (assistant* in the config) or to the built-in.
 */
export interface AssistantDef {
  name: string;
  /** One line under its name in the list, before there are messages. */
  description?: string;
  avatar?: AssistantAvatar;
  /** Who it is: added to the system prompt in its thread. Empty: a plain helpful assistant (Tiny: the built-in persona). */
  prompt?: string;
  /** A catalog id it always answers with; empty for the workspace default, then the person's pick. */
  model?: string;
  imageModel?: string | null;
  modelSettings?: AssistantModelSettings;
  /**
   * The tools it may use, out of what the person may: a server name (all its
   * tools), a tool's full name, or a built-in tool. Omitted or null: all of them.
   */
  tools?: string[] | null;
  approval?: ApprovalPreset;
  memory?: MemoryMode;
  /** What it may look for with search_chats; a part left out is at its default (DEFAULT_CHAT_SEARCH). */
  chatSearch?: Partial<ChatSearch>;
  /** Whether chats and assistants with permission to search assistants can find its conversation. Default false. */
  searchable?: boolean;
  /** Long answers rewritten as a short text, em dashes replaced, page pictures shown: null or left out for the workspace default. */
  replyPass?: boolean | null;
  noEmDashes?: boolean | null;
  screenshots?: boolean | null;
  /** A daily message, made when a person first opens the thread: HH:MM in their timezone, and what to look for. null: none. */
  checkIn?: { time: string; prompt?: string } | null;
}

// Workspace defaults are a subset of a definition. Search visibility always
// belongs to the individual conversation.
export const ASSISTANT_DEFAULT_KEYS = ['imageModel', 'modelSettings', 'tools', 'approval', 'memory', 'checkIn'] as const satisfies readonly (keyof AssistantDef)[];
export type AssistantWorkspaceDefaults = Pick<AssistantDef, typeof ASSISTANT_DEFAULT_KEYS[number]>;

/** The file an assistant is exported to and created from (`tinywebui assistants create <file>`). */
export const ASSISTANT_FILE = 'tinywebui.assistant';

/** Built-in tools every assistant keeps: they are how a turn works at all, not abilities to hand out. */
export const CORE_TOOLS = ['expand_context', 'read_document', 'ask_user', 'manage_tasks'] as const;

/**
 * The messenger frame every assistant's thread gets, whoever it is: how to
 * write, react, read a reply note and browse. Tiny's built-in persona has the
 * same rules in its own words.
 */
export function messengerFrame(name: string): string {
  return [
    'This chat is one long, ongoing conversation with the user that reads like a messenger, not a work',
    `session. You are ${name}, the persona described below: stay in character, and if they ask who you`,
    `are, you are ${name}, an assistant in this app.`,
    '',
    'Writing: like a capable person texting back, brief and direct; plain punctuation. Never use em',
    'dashes (—); use a comma, a full stop, a colon or brackets instead.',
    '',
    'Reacting: if you have the react tool, use it to react to the user\'s latest message when a person',
    'would. A reaction can stand in for a reply to a message that needs no answer. Do not react to',
    'every message.',
    '',
    'A message may start with "[Reply to ... #N: "..."]": the user is answering that earlier message.',
    '',
    'Browsing, if you can: you may search and open pages on your own. Never buy, book, post, send or',
    'change anything on a site without the user asking for exactly that.'
  ].join('\n');
}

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
  'remember about them with your memory tools, if you have them, and search their other chats when',
  'memory is thin, if you have search_chats. When they tell you something lasting about themselves',
  '(a preference, a goal, a person, a routine, something they track), save it to memory without',
  'being asked. Use what you know naturally, the way a friend would, without listing it back to them.',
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
