/**
 * What an assistant with memory of its own has remembered, for one person:
 * counted, and deleted with the assistant when they ask for that. Only on
 * memory servers that keep the assistant apart (McpHub.keepsApart), and always
 * on its own connection, so neither can reach the person's shared memory.
 *
 * It does not ask whether the assistant is set to its own memory now: one that
 * was, and was switched back, still has what it saved then.
 */
import { existsSync } from 'node:fs';
import { actionArgs, parseManifest, viewUri, type Action, type View } from '../management.ts';
import type { ManageAs, McpHub } from '../mcp.ts';

export interface OwnMemory { name: string; count: number | null; views: View[]; error: string | null }

const serversOf = (hub: McpHub) => Object.keys(hub.servers).sort()
  .filter((name) => !hub.servers[name]!.disabled && hub.isMemory(name) && hub.keepsApart(name));

/** On a stdio TinyContext, nothing was ever saved until its database is there: no need to start a process to ask. */
const neverUsed = (hub: McpHub, server: string, userId: string | null, id: string) =>
  hub.splitsByProcess(server) && !existsSync(hub.ownStorePath(server, userId, id));

async function viewsOf(hub: McpHub, server: string, as: ManageAs): Promise<View[]> {
  const uri = hub.manifests.get(server);
  if (!uri) return [];
  return parseManifest(await hub.readResourceAs(server, uri, as), hub.toolsOf(server)).views.filter((v) => v.scope === 'user');
}

/** The view that lists memories, and its action that deletes one. */
function listing(views: View[]): { view: View; remove: Action } | null {
  for (const view of views) {
    const remove = view.kind === 'table' ? view.actions.find((a) => a.target === 'row' && a.destructive && !a.input) : undefined;
    if (remove) return { view, remove };
  }
  return null;
}

async function page(hub: McpHub, server: string, view: View, as: ManageAs, limit: number) {
  const data = JSON.parse(await hub.readResourceAs(server, viewUri(view, new URLSearchParams({ limit: String(limit) })), as));
  return { rows: Array.isArray(data?.rows) ? data.rows as Record<string, unknown>[] : [], total: Number.isSafeInteger(data?.total) ? data.total as number : null };
}

export async function ownMemory(hub: McpHub, userId: string | null, id: string): Promise<OwnMemory[]> {
  return Promise.all(serversOf(hub).map(async (name) => {
    const as = { userId, persona: id };
    try {
      if (neverUsed(hub, name, userId, id)) return { name, count: 0, views: [], error: null };
      const views = await viewsOf(hub, name, as);
      const list = listing(views);
      return { name, count: list ? (await page(hub, name, list.view, as, 1)).total : null, views, error: null };
    } catch (err) {
      return { name, count: null, views: [], error: String((err as Error)?.message || err).split('\n')[0]!.slice(0, 300) };
    }
  }));
}

/**
 * Deletes all of it, or throws saying what is left. A stdio TinyContext's is a
 * file; elsewhere each memory goes through the server's own delete. The list is
 * read again until it is empty: deleting a memory that had replaced an older
 * one brings the older one back.
 */
export async function forgetOwnMemory(hub: McpHub, userId: string | null, id: string): Promise<void> {
  for (const server of serversOf(hub)) {
    if (hub.splitsByProcess(server)) { await hub.deleteOwnStore(server, userId, id); continue; }
    const as = { userId, persona: id };
    const list = listing(await viewsOf(hub, server, as));
    if (!list) throw new Error(`${server} offers no way to delete memories from here`);
    for (;;) {
      const { rows } = await page(hub, server, list.view, as, list.view.pageSize);
      if (!rows.length) break;
      for (const row of rows) {
        // A refusal ends it, so a server that never deletes cannot keep this going.
        const out = await hub.callToolAs(server, list.remove.tool, actionArgs(list.remove, row, null), as);
        if (out.isError) throw new Error(`${server}: ${out.text.split('\n')[0]!.slice(0, 300)}`);
      }
    }
  }
}
