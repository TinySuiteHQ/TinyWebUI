import { createHash } from 'node:crypto';

// List positions change between calls. Derive a stable reference from the
// permanent ID and resolve it only among rows visible to this caller.
type Kind = 'task' | 'automation' | 'assistant';

export function shortRef(kind: Kind, id: string): string {
  return kind + ':' + createHash('sha256').update(id).digest('hex').slice(0, 10);
}

export function resolveRef<T extends { id: string }>(kind: Kind, rows: T[], value: unknown): T | undefined {
  if (typeof value !== 'string' || !value) return;
  const matches = rows.filter(row => row.id === value || shortRef(kind, row.id) === value);
  return matches.length === 1 ? matches[0] : undefined;
}
