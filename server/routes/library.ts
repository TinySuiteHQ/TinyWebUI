import { json, readJson } from '../http.ts';
import { FEATURE } from '../../shared/features.ts';
import { USAGE_GROUPS } from '../../shared/api.ts';
import type { UsageFilter } from '../store/usage.ts';
import type { SearchHitView, FoldersReply, FolderReply, SearchReply, UsageReply } from '../../shared/api.ts';
import type { Route, RouteDeps } from './types.ts';

/** The sidebar's search, usage statistics, and folders. */
export function libraryRoutes({ runs, store }: Pick<RouteDeps, 'runs' | 'store'>): Route[] {
  return [
    // Full-text search across every stored message, for the sidebar's search
    // box. GET with a query string, so it is bookmarkable and cacheable like
    // any other read.
    { method: 'GET', path: /^\/api\/search$/, feature: FEATURE.SEARCH, handle: ({ res, auth, url }) => {
      const q = url.searchParams.get('q') || '';
      const limit = 30;
      // A chat mid-turn is still being written -- store.search would be
      // matching against text that has not settled, and openChat/rejoin is
      // not built to land a click in the middle of a live stream. Overfetch
      // and filter rather than ask the store to know about runs, which is a
      // server-only concept it has no business importing.
      const results = store.search.chats(q, limit * 2, auth.userId)
        .filter((r) => !runs.isRunning(r.chatId))
        .slice(0, limit);
      return json(res, 200, { results: results satisfies SearchHitView[] } satisfies SearchReply);
    } },

    // ?model= narrows every figure to one model; adding &provider= to one
    // upstream serving it.
    { method: 'GET', path: /^\/api\/usage$/, feature: FEATURE.STATISTICS, handle: ({ res, auth, url }) => {
      const q = url.searchParams;
      const filter: UsageFilter = { model: q.get('model') || undefined, provider: q.has('provider') ? q.get('provider') : undefined };
      if (q.get('report') === '1') {
        filter.report = true;
        const activity = q.get('activity');
        const request = q.get('request');
        const sort = q.get('sort');
        const zone = q.get('zone') ?? 'UTC';
        const start = q.has('start') ? Number(q.get('start')) : undefined;
        const end = q.has('end') ? Number(q.get('end')) : undefined;
        const page = Number(q.get('page') ?? '0');
        const validDate = (n: number | undefined) => n == null || (Number.isSafeInteger(n) && Math.abs(n) <= 8.64e15);
        if (!validDate(start) || !validDate(end) || (start != null && end != null && start >= end)
          || !Number.isSafeInteger(page) || page < 0 || page > 1_000_000) {
          return json(res, 400, { error: 'Invalid Usage dates or page.' });
        }
        try { new Intl.DateTimeFormat('en', { timeZone: zone }); }
        catch { return json(res, 400, { error: 'Invalid Usage time zone.' }); }
        Object.assign(filter, { start, end, zone, page, ascending: q.get('order') === 'asc',
          conversation: q.get('conversation') ?? undefined, assistant: q.get('assistant') ?? undefined });
        filter.group = USAGE_GROUPS.find((group) => group === q.get('group'));
        if (sort === 'requests' || sort === 'input' || sort === 'output' || sort === 'cost') filter.sort = sort;
        if (activity === 'chat' || activity === 'assistant') filter.activity = activity;
        if (request === 'reply' || request === 'title' || request === 'checkpoint' || request === 'generate_image' || request === 'edit_image') filter.request = request;
        return json(res, 200, { days: store.usage.rollup(auth.userId, filter),
          statistics: store.usage.statistics(auth.userId, filter), report: store.usage.report(auth.userId, filter) } satisfies UsageReply);
      }
      return json(res, 200, { days: store.usage.rollup(auth.userId, filter), statistics: store.usage.statistics(auth.userId, filter) } satisfies UsageReply);
    } },

    // Names stay a plain list (what moving a chat picks from); the folders
    // with instructions of their own come alongside, by name.
    { method: 'GET', path: /^\/api\/folders\/chat-list$/, feature: FEATURE.FOLDERS, handle: ({ res, auth }) =>
      json(res, 200, { chats: store.chats.list(-1, auth.userId) }) },

    { method: 'GET', path: /^\/api\/folders$/, feature: FEATURE.FOLDERS, handle: ({ res, auth }) =>
      json(res, 200, { folders: store.chats.listFolders(auth.userId), prompts: store.chats.folderPrompts(auth.userId) } satisfies FoldersReply) },

    { method: 'POST', path: /^\/api\/folders$/, feature: FEATURE.FOLDERS, handle: async ({ req, res, auth }) => {
      const { name, prompt } = await readJson(req);
      if (prompt !== undefined && typeof prompt !== 'string') return json(res, 400, { error: 'prompt must be text' });
      const created = store.chats.createFolder(name, auth.userId);
      if (!created) return json(res, 400, { error: 'folder name required' });
      if (prompt) store.chats.updateFolder(created, { prompt }, auth.userId);
      return json(res, 200, { folder: created } satisfies FolderReply);
    } },

    // Rename a folder (its chats move with it) and/or set its instructions.
    // The name goes in the body: a folder name may hold any character.
    { method: 'PATCH', path: /^\/api\/folders$/, feature: FEATURE.FOLDERS, handle: async ({ req, res, auth }) => {
      const { name, rename, prompt } = await readJson(req);
      if (typeof name !== 'string' || !name.trim()) return json(res, 400, { error: 'folder name required' });
      if (rename !== undefined && (typeof rename !== 'string' || !rename.trim())) return json(res, 400, { error: 'the new name cannot be blank' });
      if (prompt !== undefined && typeof prompt !== 'string') return json(res, 400, { error: 'prompt must be text' });
      const done = store.chats.updateFolder(name, { rename, prompt }, auth.userId);
      if (done === 'missing') return json(res, 404, { error: 'no such folder' });
      if (done === 'taken') return json(res, 409, { error: 'there is already a folder with that name' });
      return json(res, 200, { folder: done } satisfies FolderReply);
    } },

    // Which chats a folder holds, set in one go from its dialog: listed chats
    // join it, any it held that are not listed leave it for no folder.
    { method: 'PATCH', path: /^\/api\/folders\/chats$/, feature: FEATURE.FOLDERS, handle: async ({ req, res, auth }) => {
      const { name, chatIds, expectedIds } = await readJson(req);
      if (typeof name !== 'string' || !name.trim()) return json(res, 400, { error: 'folder name required' });
      if (!Array.isArray(chatIds) || !chatIds.every((id) => typeof id === 'string')) return json(res, 400, { error: 'chatIds must be a list of chat ids' });
      if (expectedIds !== undefined && (!Array.isArray(expectedIds) || !expectedIds.every((id) => typeof id === 'string'))) {
        return json(res, 400, { error: 'expectedIds must be a list of chat ids' });
      }
      const moved = store.chats.setFolderChats(name, chatIds, auth.userId, expectedIds);
      if (moved === 'changed') return json(res, 409, { error: 'Folder contents changed. Reopen this dialog and review the current list.' });
      if (moved === 'missing') return json(res, 404, { error: 'no such folder' });
      return json(res, 200, { folder: name, chats: moved });
    } },

    // A folder goes: its chats leave it for no folder, or with `deleteChats`
    // are deleted with it. POST, as the name rides in the body (any character).
    { method: 'POST', path: /^\/api\/folders\/delete$/, feature: FEATURE.FOLDERS, handle: async ({ req, res, auth }) => {
      const { name, deleteChats, expectedIds } = await readJson(req);
      if (typeof name !== 'string' || !name.trim()) return json(res, 400, { error: 'folder name required' });
      if (deleteChats !== undefined && typeof deleteChats !== 'boolean') return json(res, 400, { error: 'deleteChats must be true or false' });
      if (expectedIds !== undefined && (!Array.isArray(expectedIds) || !expectedIds.every((id) => typeof id === 'string'))) {
        return json(res, 400, { error: 'expectedIds must be a list of chat ids' });
      }
      const done = store.chats.deleteFolder(name, auth.userId, { withChats: deleteChats === true, expectedIds });
      if (done === 'changed') return json(res, 409, { error: 'Folder contents changed. Reopen this dialog and review the current list.' });
      if (done === 'missing') return json(res, 404, { error: 'no such folder' });
      return json(res, 200, { folder: name, chats: done.chats, chatsDeleted: deleteChats === true });
    } },

    { method: 'POST', path: /^\/api\/chats\/([\w.-]+)\/organize$/, feature: FEATURE.FOLDERS, handle: async ({ req, res, auth, params: [chatId] }) => {
      const { folder, tags } = await readJson(req);
      const found = store.chats.get(chatId, auth.userId);
      if (!found) return json(res, 404, { error: 'no such chat' });
      if (folder) store.chats.createFolder(folder, auth.userId);
      const updated = store.chats.organize(chatId, { folder, tags }, auth.userId);
      return json(res, 200, { folder: updated!.folder });
    } }
  ];
}
