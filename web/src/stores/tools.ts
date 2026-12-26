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
import { FEATURE } from '../../../shared/features.ts';
import { hasToolPrefs, leavesOut, noToolPrefs, type ToolPrefs } from '../../../shared/tool_prefs.ts';
import { useConfig } from './config.ts';
import { useSession } from './session.ts';
import type { ChatToolsReply } from '../../../shared/api.ts';

export const useChatTools = defineStore('chatTools', () => {
  const report = ref<ChatToolsReply | null>(null);
  const prefs = ref<ToolPrefs>(noToolPrefs());
  const error = ref('');
  /** Bumped once a change counts for the next turn, for whoever weighs that turn (stores/context.ts). */
  const applied = ref(0);

  let chatId: string | null = null;
  // The chat is not on the server yet: its choices are only here.
  let unsent = true;
  let edits = 0;
  let asked = 0;
  let chain: Promise<void> = Promise.resolve();

  const path = (id: string) => `/api/chats/${encodeURIComponent(id)}/tools`;
  const allowed = () => useSession().can(FEATURE.TOOLS);

  async function load() {
    if (!allowed()) return;
    const n = ++asked, before = edits, id = chatId, local = unsent;
    try {
      const out = await api.get<ChatToolsReply>(id && !local ? path(id) : '/api/chat/tools');
      if (n !== asked) return;
      report.value = out;
      error.value = '';
      // What was switched while this was on its way is newer than what it says.
      if (!local && edits === before) prefs.value = out.prefs;
    } catch (err) {
      if (n === asked) error.value = `Could not load the tools (${err.message}).`;
    }
  }

  /** Another chat is on screen (null: a new one, which starts with everything its model has). */
  function open(id: string | null) {
    if (id && id === chatId && !unsent) return;
    chatId = id;
    unsent = !id;
    edits++;
    prefs.value = noToolPrefs();
    void load();
  }

  function save() {
    const id = chatId, want = prefs.value;
    if (!id || unsent) { applied.value++; return; }
    // One at a time, so the last click is the one that stays; those it overtook are not sent.
    chain = chain.then(async () => {
      if (chatId === id && prefs.value !== want) return;
      try {
        const out = await api.patch<ChatToolsReply>(path(id), want);
        if (chatId === id && prefs.value === want) { report.value = out; error.value = ''; }
      } catch (err) {
        if (chatId !== id || prefs.value !== want) return;
        await load();
        error.value = `That was not saved (${err.message}).`;
      }
      if (chatId === id) applied.value++;
    });
  }
  function change(next: ToolPrefs) { edits++; prefs.value = next; save(); }
  const without = (list: string[], name: string, out: boolean) => (out ? [...new Set([...list, name])] : list.filter((n) => n !== name));
  const setServer = (name: string, on: boolean) => change({ ...prefs.value, disabledServers: without(prefs.value.disabledServers, name, !on) });
  const setTool = (name: string, on: boolean) => change({ ...prefs.value, disabledTools: without(prefs.value.disabledTools, name, !on) });
  const reset = () => change(noToolPrefs());

  /**
   * What a message to chat `id` takes along: a new chat's choices, once every
   * change to an existing one has landed, so the turn is the one on screen.
   */
  async function forSend(id: string): Promise<ToolPrefs | undefined> {
    if (unsent) { chatId = id; return hasToolPrefs(prefs.value) ? prefs.value : undefined; }
    await chain;
    return undefined;
  }
  /** The first message of chat `id` was taken, with the choices it carried: the chat exists now. */
  function sent(id: string, carried: ToolPrefs | undefined) {
    if (id !== chatId || !unsent) return;
    unsent = false;
    if (JSON.stringify(carried ?? noToolPrefs()) !== JSON.stringify(prefs.value)) save();
  }

  const isServerOn = (name: string) => !prefs.value.disabledServers.includes(name);
  const isToolOn = (name: string) => !prefs.value.disabledTools.includes(name);
  /** How many of a server's tools (null: the built-ins) the next turn is offered. */
  const countOn = (tools: { name: string }[], server: string | null) => tools.filter((t) => !leavesOut(prefs.value, t.name, server)).length;
  const total = computed(() => (report.value ? report.value.builtins.length + report.value.servers.reduce((n, s) => n + s.tools.length, 0) : 0));
  const on = computed(() => (report.value ? countOn(report.value.builtins, null) + report.value.servers.reduce((n, s) => n + countOn(s.tools, s.name), 0) : null));
  const changed = computed(() => hasToolPrefs(prefs.value));

  function init() {
    if (!allowed()) return;
    // The model decides what is available, and so does whoever runs the servers.
    watch([() => useSession().me.model, () => useConfig().tools], () => { void load(); });
  }

  return { report, prefs, error, applied, on, total, changed, isServerOn, isToolOn, countOn, setServer, setTool, reset, open, load, forSend, sent, init };
});
