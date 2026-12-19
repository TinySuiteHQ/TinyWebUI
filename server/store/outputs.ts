import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { scope, type Scope } from './scope.ts';

/**
 * Files the model made: text it wrote with create_file, images from
 * generate_image. One area of the Store; see index.ts. Owned through the chat
 * they were made in (chats.user_id), so every read joins it.
 */

/** 'file' for text the model wrote, 'image' for a generated picture. */
export type OutputKind = 'file' | 'image';

/** An output as listed: everything but its bytes. */
export interface OutputSummary {
  id: string;
  chatId: string;
  chatTitle: string;
  kind: OutputKind;
  filename: string;
  mime: string;
  size: number;
  created_at: number;
}

/** An output with its bytes, as a backup carries it. */
export interface OutputRecord { id: string; kind: OutputKind; filename: string; mime: string; created_at: number; data: Buffer }

export const newOutputId = () => randomBytes(6).toString('hex');

const COLUMNS = `o.id, o.chat_id AS chatId, c.title AS chatTitle, o.kind, o.filename, o.mime, o.size, o.created_at`;

export class OutputStore {
  declare db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  add(chatId: string, { kind, filename, mime, data }: { kind: OutputKind; filename: string; mime: string; data: Uint8Array }): { id: string; filename: string; mime: string; size: number; kind: OutputKind } {
    const id = newOutputId();
    this.db.prepare(`
      INSERT INTO outputs (id, chat_id, kind, filename, mime, size, created_at, data)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, chatId, kind, filename, mime, data.length, Date.now(), data);
    return { id, filename, mime, size: data.length, kind };
  }

  /** One output's description, or null (no such output, or not the user's). */
  get(id: string, userId: Scope): OutputSummary | null {
    const s = scope(userId, 'c.user_id');
    return (this.db.prepare(`
      SELECT ${COLUMNS} FROM outputs o JOIN chats c ON c.id = o.chat_id
      WHERE o.id = ? AND ${s.sql}
    `).get(id, ...s.params) as unknown as OutputSummary | undefined) ?? null;
  }

  /** One output's bytes, or null. */
  data(id: string, userId: Scope): Buffer | null {
    const s = scope(userId, 'c.user_id');
    const row = this.db.prepare(`
      SELECT o.data FROM outputs o JOIN chats c ON c.id = o.chat_id
      WHERE o.id = ? AND ${s.sql}
    `).get(id, ...s.params) as { data: Uint8Array } | undefined;
    return row ? Buffer.from(row.data) : null;
  }

  /** Every output of a chat with its bytes, oldest first: what a backup carries. Unscoped: the caller holds the chat. */
  inChat(chatId: string): OutputRecord[] {
    return (this.db.prepare('SELECT id, kind, filename, mime, created_at, data FROM outputs WHERE chat_id = ? ORDER BY created_at, id')
      .all(chatId) as unknown as (Omit<OutputRecord, 'data'> & { data: Uint8Array })[]).map((r) => ({ ...r, data: Buffer.from(r.data) }));
  }

  /** An output from a backup, under the id the caller chose (a new one: see transfer/backup.ts). */
  restore(chatId: string, { id, kind, filename, mime, created_at, data }: OutputRecord): void {
    this.db.prepare('INSERT INTO outputs (id, chat_id, kind, filename, mime, size, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, chatId, kind, filename, mime, data.length, created_at, data);
  }

  /**
   * Copies of these outputs in another chat (a fork), each under a new id;
   * old id -> new id for the ones that were there. The bytes stay in SQLite.
   */
  copyTo(ids: Iterable<string>, fromChat: string, toChat: string): Map<string, string> {
    const copy = this.db.prepare(`INSERT INTO outputs (id, chat_id, kind, filename, mime, size, created_at, data)
      SELECT ?, ?, kind, filename, mime, size, created_at, data FROM outputs WHERE id = ? AND chat_id = ?`);
    const out = new Map<string, string>();
    for (const old of new Set(ids)) {
      const id = newOutputId();
      if (copy.run(id, toChat, old, fromChat).changes) out.set(old, id);
    }
    return out;
  }

  /** Everything the user's chats made, newest first, for the Files page. */
  library(userId: Scope, limit = 300): OutputSummary[] {
    const s = scope(userId, 'c.user_id');
    return this.db.prepare(`
      SELECT ${COLUMNS} FROM outputs o JOIN chats c ON c.id = o.chat_id
      WHERE ${s.sql}
      ORDER BY o.created_at DESC, o.id
      LIMIT ?
    `).all(...s.params, limit) as unknown as OutputSummary[];
  }
}
