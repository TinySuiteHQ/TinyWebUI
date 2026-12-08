/**
 * The person's assistant chat: looked up, and made by the server the first
 * time it is opened,
 * opened from the top of the sidebar. Its unread mark is kept here, since the
 * chat is not in the sidebar's list: the daily check-in posts into it.
 */
import { defineStore } from 'pinia';
import { ref, watch } from 'vue';
import { api } from '../core/api.ts';
import type { AssistantReply } from '../../../shared/api.ts';
import { useChat } from './chat.ts';

export const useAssistant = defineStore('assistant', () => {
  /** Tiny is on for this workspace (assistantEnabled); off, the sidebar entry is gone. */
  const enabled = ref(true);
  const chatId = ref<string | null>(null);
  /** The model the workspace fixed for Tiny, or null: then the composer's pick answers. */
  const model = ref<string | null>(null);
  const unread = ref(false);
  /** Whether each reply shows the work behind it (tools, pages, the long answer). A choice per browser. */
  const showWork = ref(localStorage.getItem('tinywebui.assistant.showWork') === '1');
  watch(showWork, (on) => { localStorage.setItem('tinywebui.assistant.showWork', on ? '1' : '0'); });

  async function refresh() {
    try {
      const out = await api.get<AssistantReply>('/api/assistant');
      enabled.value = out.enabled;
      model.value = out.model ?? null;
      chatId.value = out.chatId;
      if (!out.chatId) return;
      const chat = useChat();
      if (out.unread && chat.chatId === out.chatId) {
        // A check-in landed while the chat is open: it is read, and shown.
        unread.value = false;
        await api.post(`/api/chats/${encodeURIComponent(out.chatId)}/read`).catch(() => {});
        if (!chat.busy) await chat.openChat(out.chatId, { url: false, resume: true });
      } else unread.value = Boolean(out.unread);
    } catch { /* offline or no access: the entry stays as it was */ }
  }

  async function open() {
    if (!chatId.value) {
      // The first open makes it, with its daily check-in in this browser's timezone.
      try {
        const out = await api.post<AssistantReply>('/api/assistant', { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
        chatId.value = out.chatId;
      } catch (err) { useChat().addError(`Could not open the assistant (${err.message})`); return; }
    }
    const id = chatId.value;
    if (!id) return;
    if (unread.value) await api.post(`/api/chats/${encodeURIComponent(id)}/read`).catch(() => {});
    unread.value = false;
    await useChat().openChat(id);
  }

  return { enabled, model, chatId, unread, showWork, refresh, open };
});
