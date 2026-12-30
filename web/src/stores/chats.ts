import type { ChatRenameReply, FolderReply, FoldersReply, SearchReply } from '../../../shared/api.ts';
/**
 * The sidebar's chat list (server-side, newest first), its folders, and the
 * full-text search that swaps in over it.
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api } from '../core/api.ts';
import type { ChatListReply, SearchHitView } from '../../../shared/api.ts';
import { SEARCH_AS, type SearchAs } from '../../../shared/assistant.ts';

export type ChatRow = {
  id: string, title: string, folder?: string | null, updated_at: number, running?: boolean, unread?: boolean, unreadThrough?: number,
  /** A fork: the chat it was branched from; the sidebar lists it under that one. */
  parent_id?: string | null,
  /** When it was pinned; null when it is not. Pinned chats sit above the folders. */
  pinned_at?: number | null,
  /** Who may find it with search_chats: 'chat' for an ordinary one, 'none' for a former or forked private thread. */
  search_as?: SearchAs
};
export type SearchHit = SearchHitView;

export const useChats = defineStore('chats', () => {
  const chats = ref<ChatRow[]>([]);
  const unreadCount = ref(0);
  const unreadFolders = ref<Record<string, number>>({});
  const unreadByChat = ref<Record<string, number>>({});
  const folders = ref<string[]>([]);
  /** The folders with instructions of their own: name -> prompt. */
  const prompts = ref<Record<string, string>>({});
  // Folders start collapsed; the ones opened stay open across redraws.
  const expanded = ref(new Set<string>());

  const query = ref('');
  const results = ref<SearchHit[] | null>(null);
  /** The query `results` answer; while it trails `query`, a search is on its way. */
  const answered = ref('');
  const pending = computed(() => Boolean(query.value.trim()) && answered.value !== query.value);
  let requestSeq = 0;
  let searchSeq = 0;
  let debounce: ReturnType<typeof setTimeout> | undefined;

  async function load() {
    // Many callers (polls, stream ends, edits) overlap; only the newest call
    // may write, or an older list could land last and drop a just-made chat.
    const request = ++requestSeq;
    const [c, f] = await Promise.allSettled([api.get<ChatListReply>('/api/chats'), api.get<FoldersReply>('/api/folders')]);
    if (request !== requestSeq) return;
    // On failure keep whatever is already on screen rather than blanking it.
    if (c.status === 'fulfilled') {
      unreadCount.value = c.value.unreadCount ?? 0;
      unreadFolders.value = c.value.unreadFolders ?? {};
      unreadByChat.value = c.value.unreadByChat ?? {};
      chats.value = c.value.chats || [];
    }
    if (f.status === 'fulfilled') { folders.value = f.value.folders || []; prompts.value = f.value.prompts || {}; }
  }

  /** Debounced: each keystroke would otherwise be a round trip. */
  function search(q: string) {
    query.value = q;
    clearTimeout(debounce);
    debounce = setTimeout(() => run(q), 150);
  }

  async function run(q: string) {
    const seq = ++searchSeq;
    if (!q.trim()) { results.value = null; answered.value = q; return; }
    let hits: SearchHit[] = [];
    try { hits = (await api.get<SearchReply>(`/api/search?q=${encodeURIComponent(q)}`)).results || []; } catch { /* the next keystroke retries */ }
    if (seq !== searchSeq) return; // a newer query landed first
    results.value = hits;
    answered.value = q;
  }

  function clearSearch() {
    clearTimeout(debounce);
    searchSeq++; // a slow reply must not land after this
    query.value = '';
    results.value = null;
    answered.value = '';
  }

  async function markRead(id: string, through: number) {
    await api.post<void>(`/api/chats/${encodeURIComponent(id)}/read`, { through });
  }

  /** Creates a folder; returns its name as stored (trimmed, maybe shortened). */
  async function createFolder(name: string, prompt = ''): Promise<string> {
    const body = await api.post<FolderReply>('/api/folders', { name, prompt });
    // A freshly created folder starts open, so the chats put in it are in view.
    expanded.value.add(body.folder);
    await load();
    return body.folder;
  }

  /** Makes these the folder's chats: listed ones join, the rest of its chats leave it. */
  async function setFolderChats(name: string, chatIds: string[], expectedIds?: string[]) {
    await api.patch<void>('/api/folders/chats', { name, chatIds, expectedIds });
    await load();
  }

  async function renameChat(id: string, title: string): Promise<string> {
    const body = await api.patch<ChatRenameReply>(`/api/chats/${id}`, { title });
    const row = chats.value.find((c) => c.id === id);
    if (row) row.title = body.title;
    return body.title;
  }

  /** Pins a chat above the folders, or takes it back to its place; shown at once, the reply confirms. */
  async function pinChat(id: string, pinned: boolean) {
    const row = chats.value.find((c) => c.id === id);
    const before = row?.pinned_at ?? null;
    if (row) row.pinned_at = pinned ? Date.now() : null;
    try { await api.patch<void>(`/api/chats/${id}`, { pinned }); } catch (err) {
      if (row) row.pinned_at = before;
      throw err;
    }
    await load();
  }

  /** Lets other chats' search find this one, or not (a fork of an assistant's thread, or one whose assistant is gone). */
  async function setSearchable(id: string, searchable: boolean) {
    await api.patch<ChatRenameReply>(`/api/chats/${id}`, { searchable });
    const row = chats.value.find((c) => c.id === id);
    if (row) row.search_as = searchable ? SEARCH_AS.CHAT : SEARCH_AS.NONE;
  }

  /** Renames a folder (its chats move with it) and sets its instructions. */
  async function saveFolder(name: string, { rename, prompt }: { rename: string, prompt: string }) {
    const body = await api.patch<FolderReply>('/api/folders', { name, rename, prompt });
    if (body.folder !== name && expanded.value.delete(name)) expanded.value.add(body.folder);
    await load();
  }

  /** Deletes a folder; its chats move to no folder, or with `deleteChats` go with it. */
  async function deleteFolder(name: string, deleteChats: boolean, expectedIds?: string[]) {
    await api.post<void>('/api/folders/delete', { name, deleteChats, expectedIds });
    expanded.value.delete(name);
    await load();
  }

  return { chats, unreadCount, unreadFolders, unreadByChat, folders, prompts, expanded, saveFolder, query, results, pending, load, search, clearSearch, markRead, createFolder, setFolderChats, renameChat, pinChat, setSearchable, deleteFolder };
});
