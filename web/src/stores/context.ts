/**
 * How full the open chat's context is (GET /api/context): what its next turn
 * would send, by part, against the model's window. Read again whenever that
 * can have changed: another chat or model, a turn ending, a tool switched.
 * The composer's ring and its menu both draw it.
 */
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { api } from '../core/api.ts';
import { FEATURE } from '../../../shared/features.ts';
import { useChat } from './chat.ts';
import { useConfig } from './config.ts';
import { useSession } from './session.ts';
import { useChatTools } from './tools.ts';
import { hasToolPrefs } from '../../../shared/tool_prefs.ts';
import type { ContextReply } from '../../../shared/api.ts';

export const useContextMeter = defineStore('context', () => {
  const report = ref<ContextReply | null>(null);
  /** The share of the window in use, 0 to 1, or null when the window is unknown. */
  const share = computed(() => {
    const r = report.value;
    return r?.window ? Math.min(1, r.used / r.window) : null;
  });

  // Only the newest answer counts: a slow one for the chat just left must not land on this one.
  let asked = 0;
  let request: AbortController | undefined;
  async function load() {
    const n = ++asked;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const id = useChat().chatId;
    // A chat not started yet keeps what it leaves out in the page.
    const prefs = useChatTools().prefs;
    const tools = !id && hasToolPrefs(prefs) ? `&tools=${encodeURIComponent(JSON.stringify(prefs))}` : '';
    try {
      const out = await api.get<ContextReply>(`/api/context${id ? `?chat=${encodeURIComponent(id)}&` : '?'}thinking=${encodeURIComponent(useSession().thinkingPick ?? '')}${tools}`, { signal: controller.signal });
      if (n === asked) report.value = out;
    } catch {
      // Nothing to say is better than an old chat's figures under a new one.
      if (n === asked) report.value = null;
    }
  }

  function init() {
    const session = useSession();
    if (!session.can(FEATURE.CHAT)) return;
    const chat = useChat();
    const config = useConfig();
    // While a turn runs the figure is moving anyway; it is read once it ends.
    watch([() => chat.chatId, () => session.me.model, () => session.thinkingPick], () => {
      ++asked;
      request?.abort();
      report.value = null;
    });
    watch([() => chat.model, () => chat.busy, () => session.me.model, () => session.thinkingPick, () => config.tools, () => useChatTools().applied,
      () => config.cfg?.progressUpdates, () => config.cfg?.systemPrompt], () => {
      if (!chat.busy) load();
    }, { immediate: true });
  }

  return { report, share, load, init };
});
