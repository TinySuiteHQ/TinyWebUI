/**
 * The transcript as data: every stream event folds into one model, and a
 * stored history is turned into the very same events first, so a reopened
 * chat and a live one are drawn from one code path and cannot disagree.
 *
 * Pure TypeScript with no Vue: the chat store wraps the model in reactivity,
 * and node:test runs this file as is (test/turn-model.test.ts).
 *
 * The design it draws: the answer is what streams; everything the agent did to
 * get there (reasoning, tool calls, narration between them, per-round usage)
 * is the turn's activity, in the order it happened. The page splits it at the
 * narration (segments()): what the model said to the person along the way
 * stays readable between folded runs of work ("Worked for 1m 12s"), the newest
 * run being the live status line. What needs the person -- an approval, a
 * question -- is pending, and never hidden.
 */
import { EVENT, type EventType, type ErrorKind, type RetryInfo } from '../../../shared/events.ts';
import { ORIGIN } from '../../../shared/origins.ts';
import { splitAttachmentNotes } from '../../../shared/attachment_note.ts';
import type { RawUsage } from '../../../shared/usage.ts';
import { isDeclined } from '../../../shared/declined.ts';
import { parseOutputNotes, type OutputRef } from '../../../shared/output_note.ts';
import { splitReplyNote, type ReplyRef } from '../../../shared/assistant.ts';

import type { ChatDocument, ChatImage, ChatOrigin, ChatQueueItem, ChatTask, StoredChatMessage } from '../../../shared/api.ts';

export type Doc = ChatDocument;
export type Img = ChatImage;
/** An image as a request carries it. */
export const wireImage = (img: Img) => img.messageId === undefined
  ? { ...(img.referenceOnly && { referenceOnly: true }), mime: img.mime, data: img.data ?? img.dataBase64 }
  : { messageId: img.messageId, index: img.index };
export function imageSource(img: Img, chatId: string | null): string {
  if (img.messageId !== undefined && chatId) return `/api/chats/${encodeURIComponent(chatId)}/image/${img.messageId}/${img.index}`;
  return `data:${img.mime};base64,${img.data ?? img.dataBase64 ?? ''}`;
}
export type QueueItem = ChatQueueItem;
export type Task = ChatTask;
export type AutomationOrigin = ChatOrigin;

export type ToolStep = {
  kind: 'tool', id: string, name: string,
  /** The arguments, pretty-printed: kept as text so the model holds no objects to proxy. */
  args: string,
  /** The first argument, one line: what the step is "on". */
  arg: string,
  result: string | null,
  error: boolean, compacted: boolean,
  /** running, waiting (for the person), done, denied, or how a question settled. */
  state: 'running' | 'waiting' | 'done' | 'denied' | 'no answer' | 'skipped' | 'stopped',
  startedAt: number | null, endedAt: number | null
};
export type Entry =
  | { kind: 'reasoning', id: string, text: string, startedAt: number | null, endedAt: number | null }
  | ToolStep
  /**
   * Prose the model wrote between rounds of work; `at`: when it was said (ms),
   * if known. A draft is an assistant's full answer that its message pass
   * rewrote: work, never shown as something said to the person.
   */
  | { kind: 'note', id: string, text: string, at: number | null, draft: boolean }
  | { kind: 'usage', id: string, raw: RawUsage };

export type Approval = { kind: 'approval', callId: string, name: string, allowAlways?: boolean, image?: import('../../../shared/image_models.ts').ImagePreview };
export type Question = {
  kind: 'question', callId: string | null, qid: string, question: string,
  choices: string[], allowFreeText: boolean, deadline: number | null
};
export type Pending = Approval | Question;

export type Turn = {
  kind: 'turn', id: string,
  /** The one-line status while working; null once settled. */
  status: string | null,
  activity: Entry[],
  /** The candidate answer: the newest prose, until more work follows it. */
  answer: string,
  /** Where in the activity the candidate began, so a demoted one goes back where it was spoken. */
  answerAt: number,
  /** The assistant chat's message pass has begun: the answer now is the message, not a draft. */
  replied: boolean,
  /**
   * The newest picture of the page a browser call left, as a data: URL, and
   * the call it came with. Live only: never stored, so a reopened chat has none.
   */
  shot: { id: string, src: string } | null,
  /** When its answer was written (ms): stored for a replayed one, the end of the run for a live one. */
  answeredAt: number | null,
  answerSeq?: number,
  pending: Pending[],
  /** Files the turn's tools made (create_file, generate_image), shown under the answer. */
  outputs: OutputRef[],
  notices: string[], errors: TurnError[],
  /**
   * The request is being tried again: the newest such notice, standing in for
   * all of them (one line that counts up), until the model answers or the
   * turn fails. Live only, as notices are.
   */
  retrying: (RetryInfo & { text: string }) | null,
  usage: RawUsage[],
  startedAt: number | null, finishedAt: number | null,
  done: boolean
};
/**
 * `reply`: the earlier message this one answers (the assistant chat).
 * `reactions`: the assistant's on this message, and the person's on its answer.
 */
export type Reactions = { assistant?: string, user?: string };
/** `at`: when it was sent (ms), or null for an old row that never recorded one. */
export type UserItem = { kind: 'user', id: string, seq: number | null, text: string, docs: Doc[], images: Img[], reply: ReplyRef | null, reactions: Reactions, at: number | null };
/** Asking a question again, with every attachment it was asked with: what a retry sends. */
export function retryPayload(q: UserItem & { seq: number }) {
  return { seq: q.seq, message: q.text, documentIds: q.docs.map((d) => d.id), images: q.images.map(wireImage) };
}
export type Item =
  | UserItem
  | { kind: 'automation', id: string, seq: number | null, origin: AutomationOrigin, at: number | null }
  | Turn
  | { kind: 'error', id: string, text: string };

/** Why a turn failed; `kind` says what the person can do about it, `detail` what lay under it. */
export type TurnError = { text: string, detail?: string, kind?: ErrorKind };

export type Model = {
  items: Item[],
  chat: { id: string | null, title: string },
  unreadThrough: number,
  firstUnreadSeq: number | null,
  queue: QueueItem[],
  tasks: Task[] | null,
  /** Set by next_run: a queued follow-up started a run of its own. */
  nextRun: boolean,
  /**
   * A replayed history is not timed by the clock: its events land together.
   * What timings it has come from the stored messages' own times (`at`).
   */
  replaying: boolean,
  // Where the stream is: the turn being drawn and its open thought.
  cur: Turn | null,
  thought: Extract<Entry, { kind: 'reasoning' }> | null,
  seq: number
};

// Loose by nature: events come off the wire as parsed JSON.
export type StreamEvent = { type: string, [field: string]: any };

export function createModel(chat: { id: string | null, title: string } = { id: null, title: 'New chat' }): Model {
  return { items: [], chat: { ...chat }, unreadThrough: 0, firstUnreadSeq: null, queue: [], tasks: null, nextRun: false, replaying: false, cur: null, thought: null, seq: 0 };
}

const nextId = (m: Model, prefix: string) => `${prefix}${++m.seq}`;
const short = (name: string) => name.replace(/^[^_]+__/, '');

function firstArg(args: unknown): string {
  const first = args && typeof args === 'object' ? Object.values(args)[0] : undefined;
  if (first == null) return '';
  // A batched search or read has a human-readable subject inside its first item.
  const item = Array.isArray(first) ? first[0] : first;
  if (typeof item === 'object' && item !== null) {
    if ('query' in item && typeof item.query === 'string') return item.query;
    if ('url' in item && typeof item.url === 'string') return item.url;
    return '';
  }
  return String(item ?? '');
}

/**
 * The status line for a tool call: a plain verb when the tool's name says
 * what it does, else the tool's own name. Only ever set from a real event.
 */
export function statusOf(name: string, args?: unknown): string {
  const n = short(name);
  if (n === 'ask_user') return 'Waiting for your answer';
  if (/search_chats/.test(n)) return 'Searching your chats…';
  if (/search|query|find|lookup/i.test(n)) return 'Searching…';
  if (/read_document|read|fetch|browse|open|get_/i.test(n)) {
    const arg = firstArg(args);
    return arg && arg.length < 60 && !/^\{/.test(arg) ? `Reading ${arg}…` : 'Reading…';
  }
  if (/memory|remember|recall/i.test(n)) return 'Checking memory…';
  if (/task/i.test(n)) return 'Planning…';
  return `Using ${n}…`;
}

/** When the question above was asked: where a replayed turn's time starts. */
function askedAt(m: Model): number | null {
  const prev = m.items.at(-1);
  return prev && (prev.kind === 'user' || prev.kind === 'automation') ? prev.at : null;
}

function startTurn(m: Model, now: number): Turn {
  const turn: Turn = {
    kind: 'turn', id: nextId(m, 't'), status: 'Thinking…', activity: [], answer: '', answerAt: 0, replied: false, shot: null, answeredAt: null, pending: [], outputs: [],
    notices: [], errors: [], retrying: null, usage: [], startedAt: m.replaying ? askedAt(m) : now, finishedAt: null, done: false
  };
  m.items.push(turn);
  m.cur = turn;
  return turn;
}

/** The turn events land in, started on demand. */
const turnOf = (m: Model, now: number) => m.cur ?? startTurn(m, now);

/** Closes the open thought, if any, timing it. */
function endThought(m: Model, now: number) {
  if (!m.thought) return;
  if (!m.replaying) m.thought.endedAt = now;
  // A thought that never said anything (some providers open one empty) is noise.
  if (!m.thought.text.trim() && m.cur) m.cur.activity = m.cur.activity.filter((e) => e !== m.thought);
  m.thought = null;
}

/**
 * Something followed the candidate answer, so it was narration, not the
 * answer: it joins the activity in the order it was spoken.
 */
function demote(m: Model, turn: Turn, now: number, draft = false) {
  // A replayed one was stamped with its stored message's time (TEXT's `at`).
  const at = turn.answeredAt ?? (m.replaying ? null : now);
  turn.answeredAt = null;
  if (!turn.answer.trim()) { turn.answer = ''; return; }
  // Usage for the round that spoke it can land after the prose; the note goes
  // back to where the prose began, not after it.
  turn.activity.splice(turn.answerAt, 0, { kind: 'note', id: nextId(m, 'n'), text: turn.answer, at, draft });
  turn.answer = '';
}


function step(turn: Turn, id: string): ToolStep | undefined {
  for (const e of turn.activity) if (e.kind === 'tool' && e.id === id) return e;
  return undefined;
}

/** Settles the current turn: no more status, no more waiting. */
export function finishTurn(m: Model, now = Date.now()) {
  endThought(m, now);
  const turn = m.cur;
  if (!turn) return;
  turn.status = null;
  turn.retrying = null;
  turn.done = true;
  turn.pending = [];
  if (!m.replaying) turn.finishedAt = now;
  if (turn.answeredAt == null && !m.replaying && turn.answer) turn.answeredAt = now;
  // A step still marked running when its turn ended (stopped, failed) is not.
  for (const e of turn.activity) if (e.kind === 'tool' && (e.state === 'running' || e.state === 'waiting')) e.state = 'stopped';
  // A turn opened in anticipation (a send, a rejoin) that nothing landed in
  // leaves no trace: a follow-up's user message may have closed it at once.
  if (!turn.activity.length && !turn.answer && !turn.notices.length && !turn.errors.length) m.items = m.items.filter((i) => i !== turn);
  m.cur = null;
}

/**
 * A turn's activity as the page lays it out: runs of work, folded. With
 * progress updates on (`updates`), what the model said to the person between
 * them stays readable (in a messenger thread, a message of its own; a draft
 * its message pass rewrote stays work); off, it all folds into one run, as the
 * person watched it stream and then fold. A run's times are from the moment it
 * began (the question, or the note before it) to the end of its last timed
 * step; null where that is not known.
 */
export type Segment =
  | { kind: 'work', id: string, entries: Entry[], startedAt: number | null, endedAt: number | null }
  | { kind: 'note', id: string, text: string };

export function segments(turn: Turn, { updates = false }: { updates?: boolean } = {}): Segment[] {
  const out: Segment[] = [];
  let work: Extract<Segment, { kind: 'work' }> | null = null;
  let from = turn.startedAt;
  for (const e of turn.activity) {
    // Every note, whatever its length or place: the person watched it stream
    // as the answer, and taking it away once a tool call follows reads as the
    // reply vanishing. Planning prose an endpoint sends as text shows too.
    if (updates && e.kind === 'note' && !e.draft) {
      out.push({ kind: 'note', id: e.id, text: e.text });
      work = null;
      if (e.at != null) from = e.at;
      continue;
    }
    // A round's usage can land after the note it spoke: it stays with the work
    // before, rather than opening a run of its own that holds nothing to show.
    const last = out.at(-1);
    if (!work && e.kind === 'usage' && last?.kind === 'note') {
      const prev = out.findLast((s) => s.kind === 'work');
      if (prev?.kind === 'work') { prev.entries.push(e); continue; }
    }
    if (!work) {
      work = { kind: 'work', id: e.id, entries: [], startedAt: from, endedAt: null };
      out.push(work);
    }
    work.entries.push(e);
    if ((e.kind === 'tool' || e.kind === 'reasoning') && e.endedAt != null) work.endedAt = Math.max(work.endedAt ?? 0, e.endedAt);
  }
  // Usage can arrive in a separate frame just before completion. With no
  // work to disclose, it belongs to the footer and must not move the answer.
  if (turn.answer.trim()) return out.filter((s) => s.kind !== 'work' || s.entries.some((e) => e.kind !== 'usage'));
  // Working with nothing yet to show after what was said: a fresh run, to carry the status line.
  if (!turn.done && !turn.answer.trim() && out.at(-1)?.kind !== 'work') {
    out.push({ kind: 'work', id: 'live', entries: [], startedAt: from, endedAt: null });
  }
  return out;
}

/** Opens the turn the next events land in, so the status line shows before the first one does. */
export function beginTurn(m: Model, now = Date.now()): Turn {
  finishTurn(m, now);
  return startTurn(m, now);
}

/** An error with no turn to belong to (opening a chat failed, a send was refused). */
export function addError(m: Model, text: string) {
  if (m.cur) m.cur.errors.push({ text });
  else m.items.push({ kind: 'error', id: nextId(m, 'e'), text });
}

/** The question the person sent, drawn before the server has answered anything. */
/** A document shown on a question while it is still uploading: no real id yet. */
export const UPLOADING = 'uploading:';
export const isUploading = (d: Doc) => d.id.startsWith(UPLOADING);

export function addUser(m: Model, text: string, seq: number | null = null, docs: Doc[] = [], images: Img[] = [],
  { reply = null, reactions = {}, at = null }: { reply?: ReplyRef | null, reactions?: Reactions, at?: number | null } = {}) {
  // A stored reply carries its note in the text; a message just sent is given its reply instead.
  const split = splitReplyNote(text);
  m.items.push({ kind: 'user', id: nextId(m, 'u'), seq, text: split.text, docs, images, reply: split.reply ?? reply, reactions: { ...reactions }, at });
}

type Handler = (m: Model, ev: StreamEvent, now: number) => void;
/** A stored time an event carries (replay), or null. */
const atOf = (ev: StreamEvent): number | null => (typeof ev.at === 'number' ? ev.at : null);

// Typed against every event name, so a new EVENT does not compile until it is handled here.
const HANDLERS: Record<EventType, Handler> = {
  [EVENT.CHAT]: (m, ev) => { m.chat = { id: ev.id, title: ev.title }; },
  [EVENT.USER]: (m, ev, now) => {
    // Queued input delivered into this run (steering) or starting the next one
    // (a follow-up): the turn so far closes above it. A replayed history
    // carries the stored message's own seq, documents and images.
    finishTurn(m, now);
    // A stored message says when it was sent; one arriving live was sent now.
    const at = typeof ev.at === 'number' ? ev.at : m.replaying ? null : now;
    if (ev.origin?.type === ORIGIN.AUTOMATION) m.items.push({ kind: 'automation', id: nextId(m, 'a'), seq: ev.seq ?? null, origin: ev.origin, at });
    else addUser(m, String(ev.content ?? ''), ev.seq ?? null, ev.docs ?? [], ev.images ?? [], { reactions: ev.reactions ?? {}, at });
  },
  [EVENT.QUEUE]: (m, ev) => { m.queue = ev.items || []; },
  [EVENT.NEXT_RUN]: (m) => { m.nextRun = true; },
  [EVENT.REASONING]: (m, ev, now) => {
    const turn = turnOf(m, now);
    // A fresh thought starts the next round: whatever prose stood was narration.
    if (!m.thought) {
      demote(m, turn, now);
      m.thought = { kind: 'reasoning', id: nextId(m, 'r'), text: '', startedAt: m.replaying ? null : now, endedAt: null };
      turn.activity.push(m.thought);
    }
    m.thought.text += ev.delta ?? '';
    if (!turn.answer) turn.status = 'Thinking…';
  },
  [EVENT.TEXT]: (m, ev, now) => {
    const turn = turnOf(m, now);
    endThought(m, now);
    if (!turn.answer) turn.answerAt = turn.activity.length;
    turn.answer += ev.delta ?? '';
    if (typeof ev.at === 'number') turn.answeredAt = ev.at;
    if (typeof ev.seq === 'number') turn.answerSeq = ev.seq;
    if (turn.answer.trim()) turn.status = 'Writing…';
  },
  // The assistant's message starts: everything it wrote before was its work.
  [EVENT.REPLY]: (m, _ev, now) => {
    const turn = turnOf(m, now);
    endThought(m, now);
    demote(m, turn, now, true);
    turn.replied = true;
  },
  // On the message at `seq`, or while it has none yet (just sent), the newest one.
  [EVENT.REACTION]: (m, ev) => {
    const users = m.items.filter((i): i is UserItem => i.kind === 'user');
    const target = users.find((u) => u.seq === ev.seq) ?? (users.at(-1)?.seq == null ? users.at(-1) : undefined);
    if (!target || (ev.by !== 'assistant' && ev.by !== 'user')) return;
    target.reactions = { ...target.reactions, [ev.by]: ev.emoji ?? undefined };
  },
  [EVENT.TOOL_CALL]: (m, ev, now) => {
    const turn = turnOf(m, now);
    endThought(m, now);
    demote(m, turn, now);
    turn.activity.push({
      kind: 'tool', id: ev.id, name: ev.name, args: JSON.stringify(ev.args ?? {}, null, 2), arg: firstArg(ev.args),
      result: null, error: false, compacted: false, state: 'running', startedAt: m.replaying ? atOf(ev) : now, endedAt: null
    });
    turn.status = statusOf(ev.name, ev.args);
  },
  [EVENT.TOOL_RESULT]: (m, ev, now) => {
    const s = m.cur && step(m.cur, ev.id);
    if (!s) return;
    s.result = String(ev.result ?? '');
    s.error = /^Error/.test(s.result);
    s.compacted = Boolean(ev.compacted);
    // A compacted result is a stub, so a file is only found in the full one.
    if (m.cur && !s.error) {
      for (const out of parseOutputNotes(s.result)) {
        if (!m.cur.outputs.some((o) => o.id === out.id)) m.cur.outputs.push(out);
      }
    }
    // A declined call is recognised by the result the server writes for it, so
    // a reopened chat (which keeps no approval events) says so too.
    if (isDeclined(s.result)) s.state = 'denied';
    else if (s.state === 'running' || s.state === 'waiting' || s.state === 'denied') s.state = 'done';
    s.endedAt = m.replaying ? atOf(ev) : now;
    if (m.cur && !m.cur.answer) m.cur.status = 'Thinking…';
  },
  [EVENT.SCREENSHOT]: (m, ev) => {
    const mime = String(ev.mime ?? '');
    const data = String(ev.data ?? '');
    if (!m.cur || !/^image\/(jpeg|png|webp)$/.test(mime) || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return;
    m.cur.shot = { id: String(ev.id ?? ''), src: `data:${mime};base64,${data}` };
  },
  [EVENT.APPROVAL]: (m, ev, now) => {
    const turn = turnOf(m, now);
    const s = step(turn, ev.id);
    if (s) s.state = 'waiting';
    if (!turn.pending.some((p) => p.kind === 'approval' && p.callId === ev.id)) {
      turn.pending.push({ kind: 'approval', callId: ev.id, name: ev.name || s?.name || '', ...(ev.image && { image: ev.image }), ...(ev.allowAlways === false ? { allowAlways: false } : {}) });
    }
    turn.status = 'Waiting for your approval';
  },
  [EVENT.APPROVAL_DONE]: (m, ev, now) => {
    const turn = m.cur;
    if (!turn) return;
    turn.pending = turn.pending.filter((p) => !(p.kind === 'approval' && p.callId === ev.id));
    const s = step(turn, ev.id);
    if (s) {
      s.state = ev.decision === 'deny' ? 'denied' : 'running';
      // The clock restarts: the wait for the person is not the tool's time.
      if (!m.replaying) s.startedAt = now;
    }
    turn.status = s ? statusOf(s.name, {}) : 'Thinking…';
  },
  [EVENT.QUESTION]: (m, ev, now) => {
    const turn = turnOf(m, now);
    // The question carries its own id, not the tool call's: it belongs to the
    // ask_user call still running (calls that ask are sequential).
    const ask = [...turn.activity].reverse().find((e): e is ToolStep => e.kind === 'tool' && short(e.name) === 'ask_user' && e.state === 'running');
    if (ask) ask.state = 'waiting';
    if (!turn.pending.some((p) => p.kind === 'question' && p.qid === ev.id)) {
      turn.pending.push({
        kind: 'question', callId: ask?.id ?? null, qid: ev.id, question: String(ev.question ?? ''),
        choices: ev.choices || [], allowFreeText: Boolean(ev.allowFreeText), deadline: ev.deadline ?? null
      });
    }
    turn.status = 'Waiting for your answer';
  },
  [EVENT.QUESTION_DONE]: (m, ev) => {
    const turn = m.cur;
    if (!turn) return;
    const q = turn.pending.find((p): p is Question => p.kind === 'question' && p.qid === ev.id);
    turn.pending = turn.pending.filter((p) => p !== q);
    const s = q?.callId ? step(turn, q.callId) : undefined;
    if (s) s.state = ({ timeout: 'no answer', skipped: 'skipped', cancelled: 'stopped' } as const)[ev.status as string] ?? 'running';
    turn.status = 'Thinking…';
  },
  [EVENT.TASKS]: (m, ev) => { m.tasks = ev.tasks || []; },
  // Routine context maintenance stays out of the transcript.
  [EVENT.COMPACTED]: () => {},
  [EVENT.USAGE]: (m, ev, now) => {
    const turn = turnOf(m, now);
    turn.usage.push(ev.usage);
    turn.activity.push({ kind: 'usage', id: nextId(m, 'g'), raw: ev.usage });
  },
  [EVENT.NOTICE]: (m, ev, now) => {
    const turn = turnOf(m, now);
    endThought(m, now);
    demote(m, turn, now);
    const retry = ev.retry as RetryInfo | undefined;
    if (retry) {
      turn.retrying = { text: String(ev.text ?? ''), attempt: Number(retry.attempt) || 1, of: Number(retry.of) || 1 };
      turn.status = RECONNECTING;
      return;
    }
    turn.notices.push(String(ev.text ?? ''));
  },
  [EVENT.ERROR]: (m, ev, now) => {
    const turn = turnOf(m, now);
    turn.errors.push({
      text: String(ev.error ?? 'failed'),
      ...(ev.detail ? { detail: String(ev.detail) } : {}),
      ...(ev.kind ? { kind: ev.kind as ErrorKind } : {})
    });
  },
  // The server already has the messages; the stream's end settles the turn.
  [EVENT.DELIVERY]: (m, ev) => {
    if (Number.isSafeInteger(ev.through)) m.unreadThrough = Math.max(m.unreadThrough, ev.through);
  },
  [EVENT.DONE]: () => {}
};

// What says the model was reached after all, ending a run of retries.
const REACHED = new Set<string>([EVENT.REASONING, EVENT.TEXT, EVENT.REPLY, EVENT.TOOL_CALL, EVENT.USAGE, EVENT.ERROR, EVENT.DONE]);
const RECONNECTING = 'Reconnecting…';

export function applyEvent(m: Model, ev: StreamEvent, now = Date.now()) {
  const turn = m.cur;
  if (turn?.retrying && REACHED.has(ev.type)) {
    turn.retrying = null;
    if (turn.status === RECONNECTING) turn.status = 'Thinking…';
  }
  const handle = HANDLERS[ev.type as EventType];
  if (handle) handle(m, ev, now);
}

/** A stored message, as /api/chats/:id returns it. */
export type StoredMessage = StoredChatMessage;

/**
 * A stored history, as the events a live stream would have sent for it. User
 * messages carry what the live event does not: their seq (for edit and
 * retry), and documents and images as chips.
 */
export function historyToEvents(messages: StoredMessage[], documents: Doc[] = []): StreamEvent[] {
  const out: StreamEvent[] = [];
  let lastWasAnswer = false;
  for (const msg of messages) {
    const answer = msg.role === 'assistant' && Boolean(msg.content?.trim()) && !msg.tool_calls?.length;
    const before = lastWasAnswer;
    lastWasAnswer = answer;
    if (msg.role === 'user') {
      if (msg.origin?.type === ORIGIN.AUTOMATION) { out.push({ type: EVENT.USER, origin: msg.origin, seq: msg.seq ?? null, at: msg.at }); continue; }
      // The stored text carries the model's "[Attached document ...]" notes;
      // the page shows them as chips, and edit needs them as such to drop one.
      const { text, ids } = splitAttachmentNotes(msg.content);
      const docs = ids.map((id) => documents.find((d) => d.id === id)).filter((d): d is Doc => Boolean(d));
      out.push({ type: EVENT.USER, content: text, seq: msg.seq ?? null, docs, images: msg.images || [], reactions: msg.reactions || {}, at: msg.at });
    } else if (msg.role === 'assistant') {
      if (msg.reasoning) out.push({ type: EVENT.REASONING, delta: msg.reasoning });
      // A whitespace-only content string rides alongside tool_calls on some
      // backends (DeepSeek/CoreWeave); it is not prose.
      const prose = msg.content?.trim() ? msg.content : '';
      // Stored times ride along, so a reopened chat can still say how long its work took.
      if (prose && msg.tool_calls?.length) out.push({ type: EVENT.TEXT, delta: prose, at: msg.at });
      for (const tc of msg.tool_calls || []) {
        let args = {};
        try { args = JSON.parse(tc.function.arguments || '{}'); } catch { /* keep {} */ }
        out.push({ type: EVENT.TOOL_CALL, id: tc.id, name: tc.function.name, args, at: msg.at });
      }
      // An answer right after another answer is the assistant's message to the
      // person (the reply pass, llm.ts): the one before it was its work.
      if (prose && !msg.tool_calls?.length && before) out.push({ type: EVENT.REPLY });
      if (prose && !msg.tool_calls?.length) out.push({ type: EVENT.TEXT, delta: prose, at: msg.at, seq: msg.seq });
      // Per-round usage is stored on the message, so a reopened chat still
      // shows what each round cost.
      if (msg.usage) out.push({ type: EVENT.USAGE, usage: msg.usage });
    } else if (msg.role === 'tool') {
      out.push({ type: EVENT.TOOL_RESULT, id: msg.tool_call_id, result: msg.content ?? '', compacted: Boolean(msg.compacted), at: msg.at });
      if (msg.usage?.imageRequest) out.push({ type: EVENT.USAGE, usage: msg.usage });
    }
  }
  return out;
}

/** Rebuilds the model of a stored chat. Its last turn is left open when `running`: the live stream continues it. */
export function replay(m: Model, messages: StoredMessage[], documents: Doc[] = []) {
  m.replaying = true;
  for (const ev of historyToEvents(messages, documents)) applyEvent(m, ev);
  finishTurn(m);
  m.replaying = false;
}

/* ---------- history actions: what they touch, and the handles they need ---------- */

/** What a stretch of the transcript holds, for saying what an action would remove or copy. */
export type Tally = { questions: number, answers: number, toolCalls: number, documents: number, images: number };

export function tally(items: readonly Item[]): Tally {
  const out: Tally = { questions: 0, answers: 0, toolCalls: 0, documents: 0, images: 0 };
  const docs = new Set<string>();
  for (const it of items) {
    if (it.kind === 'user') {
      out.questions++;
      for (const d of it.docs) docs.add(d.id);
      out.images += it.images.length;
    } else if (it.kind === 'automation') out.questions++;
    else if (it.kind === 'turn') {
      if (it.answer) out.answers++;
      out.toolCalls += it.activity.filter((e) => e.kind === 'tool').length;
    }
  }
  out.documents = docs.size;
  return out;
}

/**
 * The stored seq of the question each item belongs to, by item id: a question
 * is its own, a turn answers the question above it. Null where it is not yet
 * known (drawn from a live stream, before adoptSeqs).
 */
export function questionSeqs(m: Pick<Model, 'items'>): Map<string, number | null> {
  const out = new Map<string, number | null>();
  let current: number | null = null;
  for (const it of m.items) {
    if (it.kind === 'user' || it.kind === 'automation') current = it.seq;
    out.set(it.id, current);
  }
  return out;
}

/**
 * Gives a view drawn from a live stream the seqs its questions were stored
 * at (GET /api/chats/:id/questions), in order. False, changing nothing, when
 * the two disagree on how many there are: the view should then be redrawn
 * from the store instead.
 */
export function adoptSeqs(m: Model, seqs: readonly number[]): boolean {
  const asked = m.items.filter((it): it is Extract<Item, { kind: 'user' | 'automation' }> => it.kind === 'user' || it.kind === 'automation');
  if (asked.length !== seqs.length) return false;
  asked.forEach((it, i) => { it.seq = seqs[i]; });
  return true;
}
