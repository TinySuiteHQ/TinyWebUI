/**
 * The tools the open chat may use and which of them it leaves out
 * (/api/chats/:id/tools). The choice is that conversation's alone: nothing
 * here touches the deployment, which is the MCP page's business. A chat not
 * started yet has nowhere to keep its choices, so they are held here and go
 * up with its first message (stores/chat.ts, which says what chat is open).
 */
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { api } from '../core/api.ts';
import { EDIT_IMAGE } from '../../../shared/image_models.ts';
import { FEATURE } from '../../../shared/features.ts';
import { hasToolPrefs, leavesOut, noToolPrefs, type ToolPrefs } from '../../../shared/tool_prefs.ts';
import { useConfig } from './config.ts';
import { useSession } from './session.ts';
import type { ChatToolsReply } from '../../../shared/api.ts';

const SAVE_LIMIT_MS = 10_000;

export const useChatTools = defineStore('chatTools', () => {
  const report = ref<ChatToolsReply | null>(null);
  const editing = ref<ChatToolsReply['imageEditor']>();
  const imageEditor = computed(() => isToolOn(EDIT_IMAGE) ? (report.value?.imageEditor ?? editing.value) : undefined);
  const prefs = ref<ToolPrefs>(noToolPrefs());
  const loadError = ref('');
  const saveError = ref('');
  const error = computed(() => saveError.value || loadError.value);
  /** Bumped once a change counts for the next turn, for whoever weighs that turn (stores/context.ts). */
  const applied = ref(0);

  let chatId: string | null = null;
  // The chat is not on the server yet: its choices are only here.
  let unsent = true;
  let asked = 0;
  let landed = 0;
  // Choices the server has not confirmed, by chat: they outlive a failed save
  // and a visit to another chat, and no message goes out over them (forSend).
  const unsaved = new Map<string, ToolPrefs>();
  const saving = new Map<string, Promise<void>>();

  const path = (id: string) => `/api/chats/${encodeURIComponent(id)}/tools`;
  const allowed = () => useSession().can(FEATURE.TOOLS);
  const onScreen = (id: string) => id === chatId && !unsent;
  // A server that never answers must not hold a message back for good.
  const limit = () => ({ signal: AbortSignal.timeout(SAVE_LIMIT_MS) });
  const why = (err: Error) => (err.name === 'TimeoutError' ? 'the server did not answer' : err.message);

  async function load() {
    if (!allowed() && !useSession().can(FEATURE.IMAGE_EDIT)) return;
    const n = ++asked, before = landed, id = chatId, local = unsent;
    try {
      if (!allowed()) {
        const response = await api.get<Pick<ChatToolsReply,'imageEditor'>>('/api/chat/image-editor' + (id && !local ? '?id=' + encodeURIComponent(id) : ''),limit());
        if (n === asked) editing.value = response.imageEditor;
        return;
      }
      const out = await api.get<ChatToolsReply>(id && !local ? path(id) : '/api/chat/tools', limit());
      if (n !== asked) return;
      report.value = out;
      loadError.value = '';
      // What was switched here, saved since or not yet, is newer than what this says.
      if (id && !local && !unsaved.has(id) && landed === before) prefs.value = out.prefs;
    } catch (err) {
      if (n !== asked) return;
      // The old list may be another model's: none is better than a wrong one.
      report.value = null;
      loadError.value = `Could not load the tools (${why(err)}).`;
    }
  }

  /** Another chat is on screen (null: a new one, which starts with everything its model has). */
  function open(id: string | null) {
    if (id && onScreen(id)) return;
    chatId = id;
    unsent = !id;
    report.value = null;
    editing.value = undefined;
    loadError.value = saveError.value = '';
    const waiting = id ? unsaved.get(id) : undefined;
    prefs.value = waiting ?? noToolPrefs();
    if (id && waiting) void push(id).catch(() => {});
    void load();
  }

  /** Saves a chat's unsaved choices, one request at a time until the last click is the one stored. Throws when it could not. */
  function push(id: string): Promise<void> {
    const running = saving.get(id);
    if (running) return running;
    const run = (async () => {
      for (let want = unsaved.get(id); want; want = unsaved.get(id)) {
        const n = asked;
        try {
          const out = await api.patch<ChatToolsReply>(path(id), want, limit());
          if (unsaved.get(id) !== want) continue;
          unsaved.delete(id);
          if (!onScreen(id)) continue;
          landed++;
          applied.value++;
          saveError.value = '';
          // A list asked for meanwhile is the newer one.
          if (n === asked) { report.value = out; loadError.value = ''; }
        } catch (err) {
          if (unsaved.get(id) !== want) continue;
          if (onScreen(id)) saveError.value = `Not saved yet (${why(err)}). It is tried again before your next message.`;
          throw new Error(why(err));
        }
      }
    })().finally(() => saving.delete(id));
    saving.set(id, run);
    return run;
  }

  function change(next: ToolPrefs) {
    prefs.value = next;
    if (!chatId || unsent) { applied.value++; return; }
    unsaved.set(chatId, next);
    void push(chatId).catch(() => {});
  }
  const without = (list: string[], name: string, out: boolean) => (out ? [...new Set([...list, name])] : list.filter((n) => n !== name));
  const setServer = (name: string, on: boolean) => change({ ...prefs.value, disabledServers: without(prefs.value.disabledServers, name, !on) });
  const setTool = (name: string, on: boolean) => change({ ...prefs.value, disabledTools: without(prefs.value.disabledTools, name, !on) });
  const reset = () => change(noToolPrefs());

  /**
   * What a message to chat `id` takes along: a new chat's choices, once every
   * change to an existing one is stored, so the turn is the one on screen.
   * Throws when a change could not be stored: the message must then not go
   * out, since its turn would have tools the person switched off.
   */
  async function forSend(id: string): Promise<ToolPrefs | undefined> {
    if (unsent && (chatId === null || chatId === id)) { chatId = id; return hasToolPrefs(prefs.value) ? prefs.value : undefined; }
    while (unsaved.has(id)) {
      try { await push(id); } catch (err) {
        throw new Error(`Not sent: your change in the Tools menu could not be saved (${err.message}). Send again to retry.`);
      }
    }
    return undefined;
  }
  /** The first message of chat `id` was taken, with the choices it carried: the chat exists now. */
  function sent(id: string, carried: ToolPrefs | undefined) {
    if (id !== chatId || !unsent) return;
    unsent = false;
    if (JSON.stringify(carried ?? noToolPrefs()) !== JSON.stringify(prefs.value)) change(prefs.value);
  }

  const isServerOn = (name: string) => !prefs.value.disabledServers.includes(name);
  const isToolOn = (name: string) => !prefs.value.disabledTools.includes(name);
  /** How many of a server's tools (null: the built-ins) the next turn is offered. */
  const countOn = (tools: { name: string }[], server: string | null) => tools.filter((t) => !leavesOut(prefs.value, t.name, server)).length;
  const total = computed(() => (report.value ? report.value.builtins.length + report.value.servers.reduce((n, s) => n + s.tools.length, 0) : 0));
  const on = computed(() => (report.value ? countOn(report.value.builtins, null) + report.value.servers.reduce((n, s) => n + countOn(s.tools, s.name), 0) : null));
  const changed = computed(() => hasToolPrefs(prefs.value));

  function init() {
    if (!allowed() && !useSession().can(FEATURE.IMAGE_EDIT)) return;
    // The model decides what is available, and so does whoever runs the servers.
    watch([() => useSession().me.model, () => useConfig().tools], () => { void load(); });
  }

  return { imageEditor, report, prefs, error, applied, on, total, changed, isServerOn, isToolOn, countOn, setServer, setTool, reset, open, load, forSend, sent, init };
});
