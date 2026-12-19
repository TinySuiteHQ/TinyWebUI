import type { DatabaseSync } from 'node:sqlite';

/** A site's icon: its image type and bytes. */
export interface SiteIcon { mime: string; data: Buffer }

const KEEP = 2000;

// Site icons by host, as a search server sent them (TinySearch's site_icons),
// for the links to the pages a reply used. One area of the Store; see index.ts.
// A cache of public pictures, not anyone's data: shared by everyone, the
// newest KEEP kept, and nothing is lost if it is emptied.
export class SiteIconStore {
  db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  get(host: string): SiteIcon | null {
    const row = this.db.prepare('SELECT mime, data FROM site_icons WHERE host = ?').get(host) as { mime: string; data: Uint8Array } | undefined;
    return row ? { mime: row.mime, data: Buffer.from(row.data) } : null;
  }

  /** Keeps these icons, replacing what a host had, and forgets the oldest past KEEP. */
  put(icons: Record<string, SiteIcon>): void {
    const hosts = Object.keys(icons);
    if (!hosts.length) return;
    const now = Date.now();
    const upsert = this.db.prepare(`INSERT INTO site_icons (host, mime, data, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(host) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = excluded.updated_at`);
    for (const host of hosts) upsert.run(host, icons[host]!.mime, icons[host]!.data, now);
    this.db.prepare(`DELETE FROM site_icons WHERE host NOT IN
      (SELECT host FROM site_icons ORDER BY updated_at DESC LIMIT ${KEEP})`).run();
  }
}
