import { rebindArtifact } from '../../shared/artifact_note.ts';
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ChatMessage, Role } from '../harness/types.ts';
import { scope, type Scope } from './scope.ts';
import { parseColumn } from './wire.ts';
import { isNothingToday } from '../../shared/assistant.ts';

/** An image as a message carries it: base64 bytes, already normalised for the wire. */
export interface MessageImage { mime: string; data: string; [key: string]: unknown }

export interface MessageRow {
  id: number;
  chat_id: string;
  seq: number;
  role: Role;
  content: string | null;
  tool_call_id: string | null;
  tool_calls_json: string | null;
  reasoning: string | null;
  reasoning_details_json: string | null;
  artifact_id: string | null;
  stub_text: string | null;
  usage_json: string | null;
  model: string | null;
  created_at: number | null;
  images_json: string | null;
  images_dropped: number;
  origin_json: string | null;
  entry_id: string | null;
  reactions_json?: string | null;
}

/** What add() stores: a message plus what rides along with it in the row. */
export interface NewMessage extends Omit<ChatMessage, 'content'> {
  content?: string | null;
  artifact_id?: string | null;
  stub_text?: string | null;
  usage?: object;
  model?: string;
  /** The catalog entry an assistant round ran with; see messages.entry_id in schema.ts. */
  entry_id?: string | null;
  images?: MessageImage[];
  origin?: object;
}

/**
 * A message as a backup carries it (server/transfer/backup.ts): every column
 * but its images, with the tool output it points at inline. JSON columns stay
 * the strings they were stored as.
 */
export interface RestoredMessage {
  seq: number;
  role: Role;
  content: string | null;
  toolCallId: string | null;
  toolCallsJson: string | null;
  reasoning: string | null;
  reasoningDetailsJson: string | null;
  artifact: { toolName: string; argsJson: string | null; content: string; createdAt: number } | null;
  stubText: string | null;
  usageJson: string | null;
  model: string | null;
  createdAt: number | null;
  originJson: string | null;
  /** The catalog entry an assistant round ran with, when the file says. */
  entryId?: string | null;
  reactionsJson?: string | null;
}

/** One image the user attached, without its bytes: what the Files page lists. */
import type { ImageSummary } from '../../shared/api.ts';
export type { ImageSummary };

export interface ArtifactRow {
  id: string;
  chat_id: string;
  tool_name: string;
  args_json: string | null;
  content: string;
  char_len: number;
  created_at: number;
  user_id: string | null;
}

// The transcript: messages in order, and the tool-result artifacts behind them.
// One area of the Store; see index.js.

export class MessageStore {
  db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  claimUnownedArtifacts(userId: string): void {
    this.db.prepare('UPDATE artifacts SET user_id = ? WHERE user_id IS NULL').run(userId);
  }

  nextSeq(chatId: string): number {
    const row = this.db.prepare('SELECT MAX(seq) AS m FROM messages WHERE chat_id = ?').get(chatId) as { m: number | null } | undefined;
    return (row?.m ?? -1) + 1;
  }

  idAt(chatId: string, seq: number): number | undefined {
    const row = this.db.prepare('SELECT id FROM messages WHERE chat_id = ? AND seq = ?').get(chatId, seq);
    return row ? Number(row.id) : undefined;
  }

  /** Drops a chat's messages from `seq` on (a rewind). Returns how many went. */
  deleteFrom(chatId: string, seq: number): number {
    return this.db.prepare('DELETE FROM messages WHERE chat_id = ? AND seq >= ?').run(chatId, seq).changes as number;
  }

  /** Drops a chat's whole transcript and the artifacts behind it (the chat is going). */
  deleteForChat(chatId: string): void {
    this.db.prepare('DELETE FROM messages WHERE chat_id = ?').run(chatId);
    this.db.prepare('DELETE FROM artifacts WHERE chat_id = ?').run(chatId);
  }

  /** Appends one message. Append-only by design: rows are never reordered. */
  add(chatId: string, msg: NewMessage): number {
    const seq = this.nextSeq(chatId);
    this.db.prepare(`
      INSERT INTO messages
        (chat_id, seq, role, content, tool_call_id, tool_calls_json,
         reasoning, reasoning_details_json, artifact_id, stub_text, usage_json,
         model, created_at, images_json, origin_json, entry_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      chatId, seq, msg.role,
      msg.content ?? null,
      msg.tool_call_id ?? null,
      msg.tool_calls ? JSON.stringify(msg.tool_calls) : null,
      msg.reasoning ?? null,
      msg.reasoning_details ? JSON.stringify(msg.reasoning_details) : null,
      msg.artifact_id ?? null,
      msg.stub_text ?? null,
      msg.usage ? JSON.stringify(msg.usage) : null,
      msg.model ?? null,
      Date.now(),
      msg.images ? JSON.stringify(msg.images) : null,
      msg.origin ? JSON.stringify(msg.origin) : null,
      msg.entry_id ?? null
    );
    return seq;
  }

  updateUsage(chatId: string, seq: number, usage: object): void {
    this.db.prepare('UPDATE messages SET usage_json = ? WHERE chat_id = ? AND seq = ?')
      .run(JSON.stringify(usage), chatId, seq);
  }

  list(chatId: string, from = 0, before = Number.MAX_SAFE_INTEGER): MessageRow[] {
    return this.db.prepare(
      'SELECT * FROM messages WHERE chat_id = ? AND seq >= ? AND seq < ? ORDER BY seq ASC'
    ).all(chatId, from, before) as unknown as MessageRow[];
  }

  /** Pages start on a stored question so replay receives complete turns. */
  page(chatId: string, limit: number, settledBefore: number, cursor: { before?: number; around?: number; after?: number }) {
    const questionAt = (seq: number) => this.db.prepare(
      "SELECT MAX(seq) AS seq FROM messages WHERE chat_id = ? AND role = 'user' AND seq <= ? AND seq < ?"
    ).get(chatId, seq, settledBefore)?.seq as number | null;
    const boundary = (seq: number, offset = 0) => this.db.prepare(
      "SELECT seq FROM messages WHERE chat_id = ? AND role = 'user' AND seq >= ? AND seq < ? ORDER BY seq LIMIT 1 OFFSET ?"
    ).get(chatId, seq, settledBefore, offset)?.seq as number | undefined;
    let start: number;
    let end: number;
    if (cursor.after !== undefined) {
      start = boundary(cursor.after) ?? settledBefore;
      end = boundary(start, limit) ?? settledBefore;
    } else {
      end = cursor.before !== undefined ? questionAt(cursor.before) ?? 0
        : cursor.around === undefined ? settledBefore
        : boundary((questionAt(cursor.around) ?? -1) + 1) ?? settledBefore;
      const questions = this.db.prepare(
        "SELECT seq FROM messages WHERE chat_id = ? AND role = 'user' AND seq < ? ORDER BY seq DESC LIMIT ?"
      ).all(chatId, end, limit) as { seq: number }[];
      start = questions.length === limit ? questions[questions.length - 1].seq : 0;
    }
    const messages = this.list(chatId, start, end);
    const exists = (from: number, before: number) => Boolean(this.db.prepare(
      'SELECT 1 FROM messages WHERE chat_id = ? AND seq >= ? AND seq < ? LIMIT 1'
    ).get(chatId, from, before));
    return { messages, page: { start, end, hasEarlier: exists(0, start), hasLater: exists(end, settledBefore) } };
  }

  outline(chatId: string) {
    return this.db.prepare(
      "SELECT seq, SUBSTR(content, 1, 600) AS text FROM messages WHERE chat_id = ? AND role = 'user' ORDER BY seq"
    ).all(chatId) as { seq: number; text: string | null }[];
  }

  count(chatId: string, from = 0, before = Number.MAX_SAFE_INTEGER): number {
    return Number(this.db.prepare(
      'SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND seq >= ? AND seq < ?'
    ).get(chatId, from, before)?.n);
  }

  /** The seq of every question in a chat (automation runs included), in order: no content, so it is cheap. */
  questionSeqs(chatId: string): number[] {
    return this.db.prepare("SELECT seq FROM messages WHERE chat_id = ? AND role = 'user' ORDER BY seq")
      .all(chatId).map((r) => r.seq as number);
  }

  /**
   * Copies one stored row into another chat at the same seq: a fork. Usage is
   * left behind, since the fork cost nothing and Usage must not count a round
   * twice. `content` and `images` are what the fork's copy holds.
   */
  copyInto(chatId: string, row: MessageRow, { content, images, artifactId, stubText = row.stub_text }: { content: string | null; images: string | null; artifactId: string | null; stubText?: string | null }): void {
    this.db.prepare(`
      INSERT INTO messages
        (chat_id, seq, role, content, tool_call_id, tool_calls_json,
         reasoning, reasoning_details_json, artifact_id, stub_text, usage_json,
         model, created_at, images_json, origin_json, entry_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
    `).run(
      chatId, row.seq, row.role, content, row.tool_call_id, row.tool_calls_json,
      row.reasoning, row.reasoning_details_json, artifactId, rebindArtifact(stubText, artifactId),
      row.model, row.created_at, images, row.origin_json, row.entry_id
    );
  }

  /** A message from a backup, at its own seq. Usage is kept, so restored history still counts in Usage. */
  restore(chatId: string, m: RestoredMessage, artifactId: string | null): void {
    this.db.prepare(`
      INSERT INTO messages
        (chat_id, seq, role, content, tool_call_id, tool_calls_json,
         reasoning, reasoning_details_json, artifact_id, stub_text, usage_json,
         model, created_at, images_json, origin_json, entry_id, reactions_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
    `).run(
      chatId, m.seq, m.role, m.content, m.toolCallId, m.toolCallsJson,
      m.reasoning, m.reasoningDetailsJson, artifactId, rebindArtifact(m.stubText, artifactId), m.usageJson,
      m.model, m.createdAt, m.originJson, m.entryId ?? null, m.reactionsJson ?? null
    );
  }

  /** Tool output from a backup, under a new id in `chatId`. */
  restoreArtifact(chatId: string, a: NonNullable<RestoredMessage['artifact']>, owner: string | null): string {
    const id = randomBytes(12).toString('hex');
    this.db.prepare(`
      INSERT INTO artifacts (id, chat_id, tool_name, args_json, content, char_len, created_at, user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, chatId, a.toolName, a.argsJson, a.content, a.content.length, a.createdAt, owner);
    return id;
  }

  /** A copy of one artifact in another chat, under a new id. */
  copyArtifact(id: string, fromChat: string, toChat: string): string | null {
    const a = this.getArtifact(id, fromChat);
    if (!a) return null;
    const copy = randomBytes(12).toString('hex');
    this.db.prepare(`
      INSERT INTO artifacts (id, chat_id, tool_name, args_json, content, char_len, created_at, user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(copy, toChat, a.tool_name, a.args_json, a.content, a.char_len, a.created_at, a.user_id);
    return copy;
  }

  /** Rewrites one message's text: the person editing an answer. Everything else on the row stays. */
  setContent(chatId: string, seq: number, content: string): void {
    this.db.prepare('UPDATE messages SET content = ? WHERE chat_id = ? AND seq = ?').run(content, chatId, seq);
  }

  /**
   * Writes a stub onto an already-stored tool message. Apart from a person
   * editing an answer (setContent), this is the one place history is
   * rewritten, and it happens only at an epoch boundary. `content`
   * is left untouched so the human transcript keeps the full output -- only
   * what goes to the model shrinks.
   */
  setStub(messageId: number, stubText: string): void {
    this.db.prepare('UPDATE messages SET stub_text = ? WHERE id = ?').run(stubText, messageId);
  }

  /**
   * Sets (or with null clears) a reaction on a user message: `by` 'assistant'
   * is the assistant's on that message, 'user' the person's on its answer
   * (see schema.ts). False when there is no such user message.
   */
  setReaction(chatId: string, seq: number, by: 'assistant' | 'user', emoji: string | null): boolean {
    const row = this.db.prepare("SELECT reactions_json FROM messages WHERE chat_id = ? AND seq = ? AND role = 'user'")
      .get(chatId, seq) as { reactions_json: string | null } | undefined;
    if (!row) return false;
    // A damaged value starts over.
    const current = { ...parseColumn(row.reactions_json, 'object') } as Record<string, unknown>;
    if (emoji) current[by] = emoji; else delete current[by];
    const next = Object.keys(current).length ? JSON.stringify(current) : null;
    this.db.prepare('UPDATE messages SET reactions_json = ? WHERE chat_id = ? AND seq = ?').run(next, chatId, seq);
    return true;
  }

  /**
   * The newest thing said in a chat that reads as a message: the person's own
   * text, or an answer (not a call, a tool result, or a check-in prompt).
   * The assistants list previews it.
   */
  lastSaid(chatId: string): { role: 'user' | 'assistant'; content: string; at: number | null } | null {
    const rows = this.db.prepare(`
      SELECT role, content, created_at FROM messages
      WHERE chat_id = ? AND coalesce(content, '') != ''
        AND ((role = 'user' AND origin_json IS NULL) OR (role = 'assistant' AND tool_calls_json IS NULL))
      ORDER BY seq DESC LIMIT 4
    `).all(chatId) as { role: 'user' | 'assistant'; content: string; created_at: number | null }[];
    // A quiet check-in's NOTHING_TODAY is no message; the caller skips it, so a few are read.
    const said = rows.find((r) => r.role === 'user' || !isNothingToday(r.content));
    return said ? { role: said.role, content: said.content, at: said.created_at } : null;
  }

  latestUserContent(chatId: string): string | null {
    const row = this.db.prepare("SELECT content, origin_json FROM messages WHERE chat_id = ? AND role = 'user' ORDER BY seq DESC LIMIT 1")
      .get(chatId) as { content: string | null; origin_json: string | null } | undefined;
    return row && row.origin_json === null ? row.content : null;
  }

  /** The newest message the person typed (not an automation's), or null. */
  latestUserSeq(chatId: string): number | null {
    const row = this.db.prepare("SELECT seq FROM messages WHERE chat_id = ? AND role = 'user' AND origin_json IS NULL ORDER BY seq DESC LIMIT 1")
      .get(chatId) as { seq: number } | undefined;
    return row?.seq ?? null;
  }

  /**
   * The text of a turn, for a reply's quote: the user message at `seq`, or
   * with `answer` the last thing the assistant said before the next user
   * message. null when there is none.
   */
  turnText(chatId: string, seq: number, answer: boolean): string | null {
    if (!answer) {
      const row = this.db.prepare("SELECT content FROM messages WHERE chat_id = ? AND seq = ? AND role = 'user'").get(chatId, seq) as { content: string | null } | undefined;
      return row?.content ?? null;
    }
    const row = this.db.prepare(`
      SELECT content FROM messages
      WHERE chat_id = ? AND role = 'assistant' AND seq > ? AND tool_calls_json IS NULL AND coalesce(content, '') != ''
        AND seq < coalesce((SELECT min(seq) FROM messages WHERE chat_id = ? AND role = 'user' AND seq > ?), 1e18)
      ORDER BY seq DESC LIMIT 1
    `).get(chatId, seq, chatId, seq) as { content: string | null } | undefined;
    return row?.content ?? null;
  }

  /** Takes a message's images off the wire at an epoch; the transcript keeps them. */
  dropImages(messageId: number): void {
    this.db.prepare('UPDATE messages SET images_dropped = 1 WHERE id = ?').run(messageId);
  }

  /** Just metadata for a tool offer. Avoid walking years of image bytes on every turn. */
  imageSources(userId: Scope, chatId: string, limit: number) {
    const s = scope(userId,'c.user_id');
    return this.db.prepare(`
      WITH recent AS (
        SELECT m.id, m.seq, m.images_json FROM messages m JOIN chats c ON c.id=m.chat_id
        WHERE m.chat_id=? AND m.role='user' AND m.images_json IS NOT NULL AND ${s.sql}
        ORDER BY m.seq DESC LIMIT ?
      )
      SELECT m.id AS messageId, m.seq, j.key AS idx, json_extract(j.value,'$.filename') AS filename,
        json_extract(j.value,'$.referenceOnly') AS selected
      FROM recent m, json_each(CASE WHEN json_valid(m.images_json) THEN m.images_json END) j
      ORDER BY m.seq DESC,j.key LIMIT ?
    `).all(chatId,...s.params,limit,limit) as unknown as { messageId:number; seq:number; idx:number; filename:string|null; selected:number|null }[];
  }

  /** Whether any upload in the chat was kept from the chat model (Editing only). */
  hasEditingOnly(userId: Scope, chatId: string): boolean {
    const s = scope(userId, 'c.user_id');
    return Boolean(this.db.prepare(`
      SELECT 1 FROM messages m JOIN chats c ON c.id = m.chat_id,
        json_each(CASE WHEN json_valid(m.images_json) THEN m.images_json END) j
      WHERE m.chat_id = ? AND m.role = 'user' AND json_extract(j.value, '$.referenceOnly') = 1 AND ${s.sql} LIMIT 1
    `).get(chatId, ...s.params));
  }

  /**
   * Every image the user attached, newest first, for the Files page. json_each
   * reads the metadata inside SQLite, so the base64 bytes never leave it here.
   */
  imageLibrary(userId: Scope, limit = 300, chatId?: string): ImageSummary[] {
    const s = scope(userId, 'c.user_id');
    return this.db.prepare(`
      SELECT m.id AS messageId, CAST(j.key AS INTEGER) AS "index", m.chat_id AS chatId, c.title AS chatTitle,
             json_extract(j.value, '$.filename') AS filename, json_extract(j.value, '$.mime') AS mime, m.created_at
      FROM messages m JOIN chats c ON c.id = m.chat_id, json_each(CASE WHEN json_valid(m.images_json) THEN m.images_json END) j
      WHERE m.images_json IS NOT NULL AND m.role = 'user' AND ${s.sql} ${chatId === undefined ? '' : 'AND c.id = ?'}
      ORDER BY m.created_at DESC, m.id DESC, j.key ASC
      LIMIT ?
    `).all(...s.params, ...(chatId === undefined ? [] : [chatId]), limit) as unknown as ImageSummary[];
  }

  /**
   * Rewrites every stored attached image through `clean` (the bytes in, the
   * bytes to keep out, or null to leave that one as it is), one message at a
   * time so a large history never sits in memory at once. Internal plumbing,
   * across everyone: a one-time pass at startup. How many images changed.
   */
  rewriteImages(clean: (img: { mime: string; data: Buffer }) => Buffer | null): number {
    const ids = (this.db.prepare('SELECT id FROM messages WHERE images_json IS NOT NULL').all() as { id: number }[]).map((r) => r.id);
    const read = this.db.prepare('SELECT images_json FROM messages WHERE id = ?');
    const write = this.db.prepare('UPDATE messages SET images_json = ? WHERE id = ?');
    let changed = 0;
    for (const id of ids) {
      const images = parseColumn((read.get(id) as { images_json: string | null } | undefined)?.images_json, 'array');
      if (!images) continue;
      let touched = false;
      const next = images.map((img) => {
        const i = img as { mime?: unknown; data?: unknown } | null;
        if (!i || typeof i.mime !== 'string' || typeof i.data !== 'string') return img;
        const before = Buffer.from(i.data, 'base64');
        const after = clean({ mime: i.mime, data: before });
        if (!after || after.equals(before)) return img;
        touched = true;
        changed++;
        return { ...i, data: after.toString('base64') };
      });
      if (touched) write.run(JSON.stringify(next), id);
    }
    return changed;
  }

  /** One attached image's bytes, or null (no such image, or not the user's). */
  image(messageId: number, index: number, userId: Scope, chatId?: string): { mime: string; data: Buffer } | null {
    if (!Number.isSafeInteger(index) || index < 0) return null;
    const s = scope(userId, 'c.user_id');
    // The path is built here, not in SQL: node:sqlite binds a JS number as a
    // REAL, and '$[0.0]' is not a JSON path.
    const at = `$[${index}]`;
    const row = this.db.prepare(`
      SELECT json_extract(m.images_json, ? || '.mime') AS mime, json_extract(m.images_json, ? || '.data') AS data
      FROM messages m JOIN chats c ON c.id = m.chat_id
      WHERE m.id = ? AND json_valid(m.images_json) AND ${s.sql} ${chatId === undefined ? '' : 'AND c.id = ?'}
    `).get(at, at, messageId, ...s.params, ...(chatId === undefined ? [] : [chatId])) as { mime: unknown; data: unknown } | undefined;
    if (!row || typeof row.mime !== 'string' || typeof row.data !== 'string') return null;
    return { mime: row.mime, data: Buffer.from(row.data, 'base64') };
  }

  addArtifact(chatId: string, { toolName, args, content }: { toolName: string; args?: unknown; content: string }): string {
    const id = randomBytes(12).toString('hex');
    this.db.prepare(`
      INSERT INTO artifacts (id, chat_id, tool_name, args_json, content, char_len, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, chatId, toolName, JSON.stringify(args ?? {}), content, content.length, Date.now());
    return id;
  }

  resolveArtifact(ref: string, chatId: string): ArtifactRow | null {
    if (!/^[a-f0-9]{10}$/.test(ref)) return this.getArtifact(ref, chatId);
    const matches = this.db.prepare('SELECT id FROM artifacts WHERE chat_id = ? AND id GLOB ? LIMIT 2')
      .all(chatId, ref + '*');
    return matches.length === 1 ? this.getArtifact(String(matches[0]!.id), chatId) : null;
  }

  getArtifact(id: string, chatId: string): ArtifactRow | null {
    return (this.db.prepare('SELECT * FROM artifacts WHERE id = ? AND chat_id = ?').get(id, chatId) as ArtifactRow | undefined) || null;
  }
}
