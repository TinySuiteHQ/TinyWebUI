/**
 * The server-side counterpart of the settings page's Discover merge. Used by
 * automatic discovery so a startup or reconnect applies the same rules as a
 * click in the Models page: add what is new, fill the endpoint's own facts,
 * and drop only entries Discover added that the listing no longer contains.
 */
import type { DiscoveredModel } from '../../shared/api.ts';
import { freshDiscoveryId, looksDiscovered } from '../../shared/discovery.ts';
import type { ModelEntry } from './models.ts';

export interface CatalogMergeResult {
  models: ModelEntry[];
  model: string;
  added: number;
  updated: number;
  removed: number;
  changed: boolean;
}

export function mergeCatalogModels(
  models: ModelEntry[],
  currentModel: string,
  connector: string,
  found: DiscoveredModel[]
): CatalogMergeResult {
  const foundIds = new Set(found.map((m) => m.id));
  const sameConnector = (m: ModelEntry) => (m.connector || '') === connector;

  let removed = 0;
  const next: ModelEntry[] = [];
  for (const entry of models) {
    if (sameConnector(entry) && !foundIds.has(entry.model || entry.id) && looksDiscovered(entry)) {
      removed++;
      continue;
    }
    next.push({ ...entry });
  }

  let added = 0;
  let updated = 0;
  const taken = new Set(next.map((m) => m.id));
  for (const foundModel of found) {
    const existing = next.find((m) => sameConnector(m) && (m.model || m.id) === foundModel.id);
    if (existing) {
      let changed = false;
      if (existing.discovered === undefined && looksDiscovered(existing)) {
        existing.discovered = true;
        changed = true;
      }
      if (foundModel.contextWindow && existing.contextWindow !== foundModel.contextWindow) {
        existing.contextWindow = foundModel.contextWindow;
        changed = true;
      }
      if (existing.maxTokens == null && foundModel.maxOutputTokens) {
        existing.maxTokens = foundModel.maxOutputTokens;
        changed = true;
      }
      if (!existing.label && foundModel.label) {
        existing.label = foundModel.label;
        changed = true;
      }
      if (changed) updated++;
      continue;
    }

    const id = freshDiscoveryId(foundModel.id, (candidate) => taken.has(candidate));
    taken.add(id);
    next.push({
      id,
      label: foundModel.label || foundModel.id,
      model: foundModel.id,
      ...(connector ? { connector } : {}),
      ...(foundModel.contextWindow ? { contextWindow: foundModel.contextWindow } : {}),
      ...(foundModel.maxOutputTokens ? { maxTokens: foundModel.maxOutputTokens } : {}),
      ...(foundModel.images !== undefined ? { images: foundModel.images } : {}),
      discovered: true
    });
    added++;
  }

  // A removed Discover entry can have been the default. Keep a default that
  // still names an entry; otherwise start on the first one that remains.
  const current = currentModel.trim();
  let nextModel = current;
  if (!nextModel || !next.some((m) => m.id === nextModel || (m.model || m.id) === nextModel)) {
    const on = next.filter((m) => m.enabled !== false);
    nextModel = (on[0] || next[0])?.id.trim() || '';
  }

  return {
    models: next,
    model: nextModel,
    added,
    updated,
    removed,
    changed: added > 0 || updated > 0 || removed > 0 || nextModel !== currentModel
  };
}
