import { randomUUID } from 'node:crypto';
import { ALL_USERS, scope, ownerOf, type Scope } from './scope.ts';
import { parseColumn } from './wire.ts';
import type { DatabaseSync } from 'node:sqlite';
import { RETIRED_APPROVAL, threadSearchAs, type AssistantDef } from '../../shared/assistant.ts';
import type { ChatStore } from './chats.ts';

/** `builtin` of a row the config file declares and owns (config/declared.ts). */
export const CONFIG_OWNED = 'config';

export interface AssistantRow {
  id: string;
  /** Who made it (null: no-login install, or the app's own). */
  user_id: string | null;
  shared: number;
  builtin: string | null;
  def_json: string;
  created_at: number;
  updated_at: number;
}

/** A row with its definition read. A damaged definition reads as just a name, so its thread still opens. */
export interface Assistant {
  id: string;
  userId: string | null;
  shared: boolean;
  builtin: string | null;
  def: AssistantDef;
  createdAt: number;
  updatedAt: number;
}

const read = (row: AssistantRow): Assistant => {
  // Checked field by field when it was stored; only its shape is trusted here.
  const def = parseColumn(row.def_json, 'object') as AssistantDef | undefined;
  if (def && (def.approval as string | undefined) === RETIRED_APPROVAL) def.approval = 'workspace';
  return {
    id: row.id, userId: row.user_id, shared: row.shared === 1, builtin: row.builtin,
    def: def && typeof def.name === 'string' ? def : { name: 'Assistant' },
    createdAt: row.created_at, updatedAt: row.updated_at
  };
};

/**
 * Assistants: the personas a person may talk to. Someone sees their own and
 * every shared one; the definition is checked by the caller
 * (assistant/definition.ts) before it gets here.
 */
export class AssistantStore {
  db: DatabaseSync;
  chats: ChatStore;

  constructor(db: DatabaseSync, { chats }: { chats: ChatStore }) { this.db = db; this.chats = chats; }

  /** What one person sees: shared ones and their own, oldest first (the built-in first of all). */
  visible(userId: Scope): Assistant[] {
    const s = scope(userId);
    const rows = this.db.prepare(`SELECT * FROM assistants WHERE shared = 1 OR ${s.sql} ORDER BY builtin IS NULL, created_at, rowid`)
      .all(...s.params) as unknown as AssistantRow[];
    return rows.map(read);
  }

  /** One the person can see, or null. */
  get(id: string, userId: Scope): Assistant | null {
    const s = scope(userId);
    const row = this.db.prepare(`SELECT * FROM assistants WHERE id = ? AND (shared = 1 OR ${s.sql})`).get(id, ...s.params) as AssistantRow | undefined;
    return row ? read(row) : null;
  }

  /** Unscoped: a run, which already holds the chat that names it. */
  byId(id: string): Assistant | null {
    const row = this.db.prepare('SELECT * FROM assistants WHERE id = ?').get(id) as AssistantRow | undefined;
    return row ? read(row) : null;
  }

  /** The person's own, for a backup (shared ones belong to the workspace). */
  ownedBy(userId: Scope): Assistant[] {
    const s = scope(userId);
    return (this.db.prepare(`SELECT * FROM assistants WHERE shared = 0 AND builtin IS NULL AND ${s.sql} ORDER BY created_at, rowid`)
      .all(...s.params) as unknown as AssistantRow[]).map(read);
  }

  create(def: AssistantDef, { shared = false, id = randomUUID(), builtin = null }: { shared?: boolean; id?: string; builtin?: string | null }, userId: Scope): Assistant {
    const now = Date.now();
    this.db.prepare('INSERT INTO assistants (id, user_id, shared, builtin, def_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, ownerOf(userId), shared ? 1 : 0, builtin, JSON.stringify(def), now, now);
    return this.byId(id)!;
  }

  /** Replaces the definition. Whether the caller may is the route's to decide. */
  update(id: string, def: AssistantDef): Assistant | null {
    this.db.exec('BEGIN');
    try {
      const changed = this.db.prepare('UPDATE assistants SET def_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(def), Date.now(), id).changes;
      if (changed) {
        // A thread is titled after its assistant, so a rename shows in every place a chat title does.
        this.chats.retitleThreads(id, def.name);
        this.chats.setThreadsSearchAs(id, threadSearchAs(def));
      }
      this.db.exec('COMMIT');
      return changed ? this.byId(id) : null;
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }

  /**
   * Deletes one (never the app's own). Its threads are kept as ordinary chats,
   * so nobody loses a conversation because the persona went; the check-ins
   * that posted into them go, since they were the assistant's.
   */
  delete(id: string): boolean {
    this.db.exec('BEGIN');
    try {
      this.chats.releaseThreads(id);
      const gone = this.db.prepare('DELETE FROM assistants WHERE id = ? AND (builtin IS NULL OR builtin = ?)').run(id, CONFIG_OWNED).changes > 0;
      if (gone) this.db.exec('COMMIT'); else this.db.exec('ROLLBACK');
      return gone;
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }

  /** Gives pre-account assistants to the first local administrator, as chats are. */
  claimUnowned(userId: string): void {
    this.db.prepare('UPDATE assistants SET user_id = ? WHERE user_id IS NULL AND builtin IS NULL').run(userId);
  }

  /** The ones the config file declares. */
  fromConfig(): Assistant[] {
    return (this.db.prepare('SELECT * FROM assistants WHERE builtin = ?').all(CONFIG_OWNED) as unknown as AssistantRow[]).map(read);
  }

  /** Every assistant, for an admin's or the CLI's view. */
  all(): Assistant[] {
    return this.visible(ALL_USERS);
  }
}
