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

const COLUMNS = `o.id, o.chat_id AS chatId, c.title AS chatTitle, o.kind, o.filename, o.mime, o.size, o.created_at`;

export class OutputStore {
  declare db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  add(chatId: string, { kind, filename, mime, data }: { kind: OutputKind; filename: string; mime: string; data: Uint8Array }): { id: string; filename: string; mime: string; size: number; kind: OutputKind } {
    const id = randomBytes(6).toString('hex');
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
