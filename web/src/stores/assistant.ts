/**
 * The person's assistants: the list the sidebar shows in its Assistants view,
 * like a messenger's conversations (each with its thread's last message,
 * unread mark and whether it is writing), which one the open chat is a thread
 * with, and making, changing and deleting them. A thread is made by the server
 * the first time it is opened. The list is refreshed whenever the chat list
 * is, since a check-in may have posted into a thread meanwhile.
 */
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { api } from '../core/api.ts';
import type { AssistantsReply, AssistantListing, AssistantDetailReply, AssistantMemoryReply, AssistantToolsReply } from '../../../shared/api.ts';
import { ASSISTANT_NAME, type AssistantDef } from '../../../shared/assistant.ts';
import { useChatTools } from './tools.ts';
import { useSession } from './session.ts';
import { useChat } from './chat.ts';

const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export const useAssistant = defineStore('assistant', () => {
  /** Assistants are on for this workspace (assistantEnabled); off, the sidebar entry is gone. */
  const enabled = ref(true);
  /** This person may make shared assistants (and edit them). */
  const canShare = ref(false);
  const list = ref<AssistantListing[]>([]);
  /** Whether each reply shows the work behind it (tools, pages, the long answer). A choice per browser. */
  const showWork = ref(localStorage.getItem('tinywebui.assistant.showWork') === '1');
  watch(showWork, (on) => { localStorage.setItem('tinywebui.assistant.showWork', on ? '1' : '0'); });

  const chat = useChat();
  /** The assistant the open chat is a thread with, or null. */
  const current = computed(() => (chat.messenger ? list.value.find((a) => a.id === chat.assistantId) ?? null : null));
  /** What the open thread's assistant is called: its words go wherever the chat names it. */
  const name = computed(() => current.value?.name ?? ASSISTANT_NAME);
  /** The model the open thread always answers with, or null: then the composer's pick answers. */
  const model = computed(() => current.value?.model ?? null);
  const unreadCount = computed(() => list.value.reduce((sum, a) => sum + a.unreadCount, 0));

  /**
   * In a messenger's order: threads by their newest activity, then the ones
   * not opened yet, the built-in first. Writing now counts as newest.
   */
  const ordered = computed(() => [...list.value].sort((a, b) => {
    const at = (x: AssistantListing) => (x.running ? Number.MAX_SAFE_INTEGER : x.activeAt ?? -1);
    return at(b) - at(a) || Number(b.builtin) - Number(a.builtin);
  }));

  let refreshSeq = 0;
  async function refresh() {
    const request = ++refreshSeq;
    try {
      const out = await api.get<AssistantsReply>('/api/assistants');
      if (request !== refreshSeq) return;
      enabled.value = out.enabled;
      canShare.value = out.canShare;
      list.value = out.assistants;
    } catch { /* offline or no access: the list stays as it was */ }
  }

  function put(row: AssistantListing) {
    const at = list.value.findIndex((a) => a.id === row.id);
    if (at >= 0) list.value.splice(at, 1, row); else list.value.push(row);
  }

  /** Opens the person's thread with an assistant, making it (and its check-in, in this browser's timezone) the first time. */
  let openRequest = 0;
  async function open(id: string) {
    const request = ++openRequest;
    const origin = chat.navigationVersion;
    let row = list.value.find((a) => a.id === id);
    if (!row?.chatId) {
      try {
        row = await api.post<AssistantListing>(`/api/assistants/${encodeURIComponent(id)}/thread`, { timezone: tz() });
        put(row);
      } catch (err) { chat.addError(`Could not open the assistant (${err.message})`); return; }
    }
    if (request !== openRequest || origin !== chat.navigationVersion) return;
    const chatId = row.chatId!;
    await chat.openChat(chatId);
  }

  const detail = (id: string) => api.get<AssistantDetailReply>(`/api/assistants/${encodeURIComponent(id)}`);
  const tools = () => api.get<AssistantToolsReply>('/api/assistants/tools');

  /** What it remembers apart from the person's shared memory; empty where no server keeps it apart. */
  const memory = (id: string) => api.get<AssistantMemoryReply>(`/api/assistants/${encodeURIComponent(id)}/memory`);

  async function create(def: AssistantDef, shared: boolean): Promise<AssistantDetailReply> {
    const made = await api.post<AssistantDetailReply>('/api/assistants', { def, shared });
    put(made);
    return made;
  }

  /** Sends only what changed; null puts a field back to its default. */
  async function update(id: string, patch: Record<string, unknown>): Promise<AssistantDetailReply> {
    const saved = await api.patch<AssistantDetailReply>(`/api/assistants/${encodeURIComponent(id)}`, { def: patch, timezone: tz() });
    put(saved);
    if (chat.assistantId === id) { void useChatTools().load(); void useSession().loadAccess(); }
    return saved;
  }

  /**
   * Its thread stays, as an ordinary chat: the chat list picks it up. `thread` deletes the person's own
   * thread instead, and `memories` what it remembered on its own.
   */
  async function remove(id: string, { memories = false, thread = false } = {}) {
    const query = new URLSearchParams({ ...(memories ? { memories: 'delete' } : {}), ...(thread ? { thread: 'delete' } : {}) }).toString();
    await api.del<void>(`/api/assistants/${encodeURIComponent(id)}${query ? `?${query}` : ''}`);
    if (thread && chat.messenger && chat.assistantId === id) chat.newChat();
    list.value = list.value.filter((a) => a.id !== id);
  }

  return { enabled, canShare, list, ordered, current, name, model, unreadCount, showWork, refresh, open, detail, tools, memory, create, update, remove };
});
