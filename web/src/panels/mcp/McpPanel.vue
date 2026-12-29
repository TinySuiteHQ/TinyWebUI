<script setup lang="ts">
/**
 * MCP: every connected server on one page in the main column. Each card shows
 * what the server is and whether it is up, opens its management views (what a
 * person may open was decided server side), and, for whoever manages the
 * servers, its tools with their switches and approval, and a menu to edit,
 * reconnect, disable or remove it. Adding a server, the raw config file and
 * the global approval mode are above the list. Everything here is for the
 * whole deployment; what one chat uses is chosen in its composer.
 */
import { computed, nextTick, reactive, ref, watch } from 'vue';
import { api } from '../../core/api.ts';
import { FEATURE } from '../../../../shared/features.ts';
import { useConfig } from '../../stores/config.ts';
import { useSession } from '../../stores/session.ts';
import { useChat } from '../../stores/chat.ts';
import { PANEL, usePanels } from '../../stores/panels.ts';
import { usePanel } from '../usePanel.ts';
import { TOOL_APPROVALS } from '../settings/draft.ts';
import { onCount, useToolActions } from './tool_actions.ts';
import IntegrationView from '../../chat/IntegrationView.vue';
import ServerTools from './ServerTools.vue';
import ToolRow from './ToolRow.vue';
import LongError from './LongError.vue';
import ServerDialog from './ServerDialog.vue';
import ServerMenu from './ServerMenu.vue';
import { useConfirmation } from '../../stores/confirmation.ts';
import Icon from '../../ui/Icon.vue';

import type { IntegrationServer, IntegrationsReply, McpSaveReply, McpServersReply, McpTestReply, ToolsReply, ToolView } from '../../../../shared/api.ts';

type ToolServer = ToolsReply['servers'][number];
// A manifest names a kind of icon; the page draws it in its own line set, never the server's glyph.
const ICON: Record<string, string> = { memory: 'history', search: 'search', database: 'data', globe: 'search', tool: 'mcp', plug: 'mcp' };
// TinySuite's own servers get their mark, shipped with the page; the id only
// picks one of these files, so a server still supplies no markup or URL.
const LOGO: Record<string, string> = { tinycontext: '/icons/tinycontext.svg', tinysearch: '/icons/tinysearch.svg' };
const enc = encodeURIComponent;

const config = useConfig();
const panels = usePanels();
// The page's ×: back to where a chat starts, as New chat in the sidebar does.
async function toNewChat() { if (await panels.closeAll()) useChat().newChat(); }
const session = useSession();
const { toggleTool, setApproval, defaultApproval, retry, toggleServer } = useToolActions();

const manages = computed(() => session.can(FEATURE.MCP));
const usesViews = computed(() => session.can(FEATURE.INTEGRATIONS));

/* ---------- the server list: management views and tools, merged by name ---------- */

const state = ref<IntegrationsReply>({ servers: [], multiUser: false });
const loading = ref(false);
const error = ref('');
let seq = 0;

async function loadIntegrations() {
  if (!usesViews.value) return;
  const mine = ++seq;
  loading.value = true;
  try {
    const data = await api.get<IntegrationsReply>('/api/integrations');
    if (mine !== seq) return;
    state.value = data;
    error.value = '';
    if (current.value && !state.value.servers.some((s) => s.name === current.value?.server)) page.value = { kind: 'list' };
  } catch (err) {
    if (mine === seq) error.value = err.message;
  } finally {
    if (mine === seq) loading.value = false;
  }
}

const toolData = computed<ToolsReply | null>(() => (manages.value ? config.tools : null));
const cards = computed(() => {
  const byTools = new Map<string, ToolServer>((toolData.value?.servers || []).map((s) => [s.name, s]));
  const byViews = new Map<string, IntegrationServer>(state.value.servers.map((s) => [s.name, s]));
  const names = [...new Set([...byTools.keys(), ...byViews.keys()])];
  return names.map((name) => ({ name, info: byViews.get(name) || null, tools: byTools.get(name) || null }));
});
const builtins = computed<ToolView[]>(() => toolData.value?.internal || []);

/*
 * Three tiers: built into TinyWebUI, bundled with it (the TinySuite servers,
 * whose Manage pages show what each keeps, did and failed), and whatever
 * someone added after. Which servers are bundled is the server's call, read
 * off the package each runs from, not the name it was given.
 */
type Card = { name: string, info: IntegrationServer | null, tools: ToolServer | null };
const isBundled = (c: Card) => Boolean(c.tools?.bundled ?? c.info?.bundled);
const tiers = computed(() => [
  { id: 'bundled', title: 'Bundled with insights', note: 'Shipped with TinyWebUI. Manage opens what each one keeps, did and failed.', cards: cards.value.filter(isBundled) },
  { id: 'third-party', title: 'Third-party', note: 'Servers added here or in the config file. Manage appears only if the server offers it.', cards: cards.value.filter((c) => !isBundled(c)) }
  // Whoever manages the servers always sees where an added one would go.
].filter((t) => t.cards.length || (t.id === 'third-party' && manages.value)));

const status = (c: Card) => c.tools?.status || c.info?.status || 'error';
// The same words as the server's row under Tools, never the raw status.
const STATUS_WORD: Record<string, string> = { ok: 'Connected', error: 'Connection failed', disabled: 'Disabled' };
const statusWord = (s: string) => STATUS_WORD[s] || s;
const iconOf = (c: Card) => ICON[c.info?.manifest?.icon ?? 'plug'] || 'mcp';
// The marks are TinySuite's, so only a bundled server gets one: a manifest id alone could claim it.
const logo = (c: Card) => {
  const m = c.info?.manifest;
  return isBundled(c) && m && Object.hasOwn(LOGO, m.id) ? LOGO[m.id] : null;
};
const meta = (c: Card) => {
  const m = c.info?.manifest;
  const count = c.tools ? c.tools.tools.length : c.info?.tools;
  return [m?.title && c.name !== m.title ? c.name : null, m?.version ? `v${m.version}` : null,
    count != null ? `${count} tool${count === 1 ? '' : 's'}` : null].filter(Boolean).join(' · ');
};

/* ---------- which page: the list, one server's views, or the config file ---------- */

type View = { kind: 'list' } | { kind: 'manage', server: string, view: string } | { kind: 'config' };
const page = ref<View>({ kind: 'list' });
const current = computed(() => (page.value.kind === 'manage' ? page.value : null));
const server = computed(() => (current.value ? state.value.servers.find((s) => s.name === current.value?.server) : null));
const view = computed(() => server.value?.manifest?.views.find((v) => v.id === current.value?.view));
const title = computed(() => {
  if (page.value.kind === 'config') return 'mcp.json';
  if (current.value) return server.value?.manifest?.title || current.value.server;
  return 'MCP';
});

function manage(name: string) {
  const s = state.value.servers.find((x) => x.name === name);
  if (!s?.manifest) return;
  const first = s.manifest.views.find((v) => v.available) || s.manifest.views[0];
  if (first) page.value = { kind: 'manage', server: name, view: first.id };
}
function back(): boolean {
  if (page.value.kind === 'list') return false;
  page.value = { kind: 'list' };
  void loadIntegrations();
  return true;
}

/* ---------- changing the servers ---------- */

const dialog = ref<{ name: string | null } | null>(null);
/** What a card's menu said last, and what is under way on it. */
const said = reactive<Record<string, string>>({});
const toolsOpen = reactive<Record<string, boolean>>({});
const cardEls: Record<string, HTMLElement | null> = {};

async function refresh() {
  await Promise.all([config.loadTools(), config.loadMcp(), config.load(), loadIntegrations()]);
}
async function onSaved(name: string, notes: string[]) {
  dialog.value = null;
  said[name] = notes.join(' ');
  await refresh();
}
async function showTools(name: string) {
  toolsOpen[name] = true;
  await nextTick();
  cardEls[name]?.scrollIntoView({ block: 'start', behavior: 'smooth' });
}
async function reconnect(name: string) {
  said[name] = 'Reconnecting…';
  await retry(name);
  said[name] = '';
  void loadIntegrations();
}
async function testSaved(name: string) {
  said[name] = 'Testing…';
  try {
    const out = await api.post<McpTestReply>('/api/mcp/servers/test', { base: name, server: {} });
    said[name] = out.ok ? `The test connected: ${out.tools.length} ${out.tools.length === 1 ? 'tool' : 'tools'}. It is still disabled.` : `The test did not connect: ${out.error}`;
  } catch (err) { said[name] = err.message; }
}
async function toggle(name: string, disabled: boolean) {
  said[name] = disabled ? 'Disabling…' : 'Connecting…';
  await toggleServer(name, disabled);
  said[name] = '';
  void loadIntegrations();
}
async function remove(name: string) {
  if (!await useConfirmation().ask({
    title: `Remove ${name}?`, label: 'Remove server',
    detail: 'Its entry in the config file is deleted, with any credentials in it, and its tools are gone for everyone. To keep the entry, disable it instead.'
  })) return;
  said[name] = 'Removing…';
  const rev = config.mcp?.revision;
  try { await api.del<McpServersReply>(`/api/mcp/servers/${enc(name)}${rev ? `?revision=${enc(rev)}` : ''}`); said[name] = ''; } catch (err) { said[name] = err.message; }
  await refresh();
}

/* ---------- the global approval mode: saved as it changes, like the per-tool rows ---------- */

const approval = computed(() => config.tools?.toolApproval || config.cfg?.toolApproval || 'writes');
const approvalLocked = computed(() => !session.me.isAdmin || !session.can(FEATURE.SETTINGS) || config.isLocked('toolApproval') || Boolean(config.cfg?.frozen));
const approvalWhy = computed(() => {
  if (!session.me.isAdmin || !session.can(FEATURE.SETTINGS)) return 'Only an administrator with settings access can change this.';
  if (config.cfg?.frozen) return 'frozen deployment: change the config file';
  return config.isLocked('toolApproval') ? 'set in code' : 'Whether MCP tool calls wait for approval. Ask all applies to every tool.';
});
const approvalMsg = ref('');
async function setMode(e: Event) {
  const toolApproval = (e.target as HTMLSelectElement).value;
  approvalMsg.value = '';
  try {
    await api.post<void>('/api/config', { toolApproval });
    await Promise.all([config.load(), config.loadTools()]);
  } catch (err) { approvalMsg.value = err.message; }
}

/* ---------- the raw config file ---------- */

const text = ref('');
const msg = ref('');
const saving = ref(false);
/** The file as it was read into the editor; someone else's save since then is a conflict. */
const revision = ref('');
const conflict = ref(false);
/** Being read again: what is typed now would be replaced by it. */
const fileLoading = ref(false);
watch(() => config.mcp, (m) => { if (m) { text.value = m.text; revision.value = m.revision; } }, { immediate: true });
const fileLocked = computed(() => Boolean(config.mcp?.locked));
const where = computed(() => {
  const m = config.mcp;
  if (!m) return config.mcpError;
  return m.locked ? 'set in code (read-only)' : m.path;
});

async function reloadFile() {
  await config.loadMcp();
  if (config.mcp) text.value = config.mcp.text;
  conflict.value = false;
  msg.value = '';
}

async function saveFile({ anyway = false } = {}) {
  saving.value = true;
  conflict.value = false;
  try {
    const out = await api.post<McpSaveReply>('/api/mcp', { text: text.value, ...(anyway ? {} : { revision: revision.value }) });
    await Promise.all([config.loadTools(), config.loadMcp()]);
    msg.value = out.mcpErrors?.length ? out.mcpErrors.join('; ') : 'connected';
    await config.load();
    void loadIntegrations();
  } catch (err) {
    conflict.value = err.status === 412;
    msg.value = conflict.value ? '' : err.message;
  } finally {
    saving.value = false;
  }
}

async function openFile() {
  msg.value = '';
  conflict.value = false;
  page.value = { kind: 'config' };
  fileLoading.value = true;
  await config.loadMcp();
  fileLoading.value = false;
}

// Re-read on every open: what a server offers can change between visits, and
// the composer menu may have switched tools since.
const { isOpen } = usePanel(PANEL.MCP, {
  onOpen: () => {
    page.value = { kind: 'list' };
    msg.value = '';
    approvalMsg.value = '';
    for (const name of Object.keys(said)) delete said[name];
    return Promise.all([loadIntegrations(), ...(manages.value ? [config.loadMcp(), config.loadTools()] : [])]);
  },
  onClose: ({ swapping }) => { if (!swapping) useChat().focusTick++; },
  onEscape: back
});
</script>

<template>
  <section :id="PANEL.MCP" :class="{ open: isOpen }" aria-label="MCP">
    <div class="panel-head">
      <button v-if="page.kind !== 'list'" type="button" class="set-back adm-back" @click="back"><Icon name="arrowLeft" size="1rem" />All</button>
      <h2>{{ title }}</h2>
      <button type="button" class="icon-btn panel-close" aria-label="Close MCP" title="Close" @click="toNewChat"><Icon name="x" /></button>
    </div>

    <div class="mcp-content">
      <!-- ---------- the config file ---------- -->
      <div v-if="page.kind === 'config'" class="sec">
        <div class="sec-h">Config file <span id="mcpPath" class="usage">{{ where }}</span></div>
        <p class="field-hint">The same servers as on the MCP page, credentials included.</p>
        <textarea id="mcpText" v-model="text" rows="16" spellcheck="false" :readonly="fileLocked || fileLoading" aria-label="MCP config" />
        <div class="row">
          <div class="usage">{{ msg }}</div>
          <div class="no-shrink"><button type="button" :disabled="fileLocked || fileLoading || saving" @click="saveFile()">{{ saving ? 'Reconnecting…' : 'Save and reconnect' }}</button></div>
        </div>
        <div v-if="conflict" class="server-test" role="alert">
          <b>Someone changed the file since you opened it</b>
          <p class="field-hint">Overwriting it replaces what they saved with the text above.</p>
          <div class="row-actions"><button type="button" @click="reloadFile">Load the current file</button><button type="button" class="danger" :disabled="saving" @click="saveFile({ anyway: true })">Overwrite it</button></div>
        </div>
      </div>

      <!-- ---------- one server's management views ---------- -->
      <template v-else-if="page.kind === 'manage'">
        <template v-if="server?.manifest && view">
          <div class="int-tabs" role="tablist">
            <button v-for="v in server.manifest.views" :key="v.id" type="button" role="tab" :aria-selected="v.id === view.id"
                    :class="{ active: v.id === view.id, off: !v.available }" @click="page = { kind: 'manage', server: server.name, view: v.id }">{{ v.title }}</button>
          </div>
          <div v-if="!view.available" class="int-view"><p class="int-notice">{{ view.reason || 'Not available to you.' }}</p></div>
          <IntegrationView v-else :key="`${server.name}/${view.id}`" :view="view" :base="`/api/integrations/${enc(server.name)}/views/${enc(view.id)}`" />
        </template>
        <p v-else class="empty">This server no longer offers that page.</p>
      </template>

      <!-- ---------- every server ---------- -->
      <template v-else>
        <div v-if="manages" class="page-toolbar">
          <button v-if="!fileLocked" id="addServer" type="button" class="primary" @click="dialog = { name: null }"><Icon name="plus" size=".875rem" />Add server</button>
          <span v-else class="page-toolbar-note">Servers are set in code, or frozen.</span>
          <span class="grow" />
          <label class="mcp-mode" for="mcpApproval" :title="approvalWhy">Ask before running</label>
          <select id="mcpApproval" :value="approval" :disabled="approvalLocked" :title="approvalWhy" @change="setMode">
            <option v-for="[v, l] in TOOL_APPROVALS" :key="v" :value="v">{{ l }}</option>
          </select>
          <button id="editMcpJson" type="button" @click="openFile">{{ fileLocked ? 'View JSON' : 'Edit JSON' }}</button>
        </div>
        <p v-if="approvalMsg" class="int-error">{{ approvalMsg }}</p>
        <p v-if="error" class="int-error">{{ error }}</p>
        <p v-if="manages && config.toolsError" class="int-error">{{ config.toolsError }}</p>

        <section v-if="builtins.length" class="mcp-tier" aria-labelledby="mcp-tier-builtin">
          <div class="mcp-tier-head"><h3 id="mcp-tier-builtin">Built-in</h3></div>
          <section class="panel-card int-card">
            <div class="int-head">
              <span class="int-icon"><Icon :name="ICON.tool" /></span>
              <div class="int-name"><h4>Built-in tools</h4><span class="usage">part of TinyWebUI · never ask before running</span></div>
            </div>
            <details class="int-tools">
              <summary>Tools · {{ onCount(builtins) }}</summary>
              <div class="tool-list">
                <ToolRow v-for="t in builtins" :key="t.name" :tool="t" :read-only="config.readOnly" :default-approval="defaultApproval(t)"
                         @toggle="toggleTool(t.name, $event)" @approval="setApproval(t.name, $event)" />
              </div>
            </details>
          </section>
        </section>

        <p v-if="loading && !cards.length" class="empty">Loading…</p>
        <p v-else-if="!cards.length && !manages" class="empty">No MCP servers are connected.</p>

        <section v-for="tier in tiers" :key="tier.id" class="mcp-tier" :aria-labelledby="`mcp-tier-${tier.id}`">
          <div class="mcp-tier-head"><h3 :id="`mcp-tier-${tier.id}`">{{ tier.title }}</h3><p>{{ tier.note }}</p></div>
          <p v-if="!tier.cards.length" class="mcp-tier-empty">None yet.{{ fileLocked ? '' : ' Add one with Add server.' }}</p>
          <section v-for="c in tier.cards" :key="c.name" :ref="(el) => { cardEls[c.name] = el as HTMLElement | null; }" class="panel-card int-card">
            <div class="int-head">
              <img v-if="logo(c)" class="int-icon int-logo" :src="logo(c) ?? undefined" alt="">
              <span v-else class="int-icon"><Icon :name="iconOf(c)" /></span>
              <div class="int-name"><h4>{{ c.info?.manifest?.title || c.name }}</h4><span class="usage">{{ meta(c) }}</span></div>
              <span class="int-chips">
                <span class="chip" :class="{ 'chip-ok': status(c) === 'ok', 'chip-bad': status(c) === 'error' }">{{ statusWord(status(c)) }}</span>
                <span v-if="state.multiUser && c.info" class="chip">{{ c.info.perUser ? 'per person' : 'shared by everyone' }}</span>
              </span>
              <ServerMenu v-if="c.tools" :name="c.name" :status="status(c)" :locked="fileLocked" @edit="dialog = { name: c.name }" @tools="showTools(c.name)"
                          @test="testSaved(c.name)" @reconnect="reconnect(c.name)" @toggle="toggle(c.name, $event)" @remove="remove(c.name)" />
            </div>
            <p v-if="said[c.name]" class="int-notice" role="status">{{ said[c.name] }}</p>
            <p v-if="c.info?.manifest?.description" class="int-desc">{{ c.info.manifest.description }}</p>
            <LongError v-if="c.info?.error && !c.tools" class="int-error" :text="c.info.error" />
            <p v-if="c.info?.manageError" class="int-error">Management page unavailable: {{ c.info.manageError }}</p>
            <button v-if="c.info?.manifest?.views.length" type="button" class="primary" @click="manage(c.name)">Manage</button>
            <p v-else-if="!manages && status(c) === 'ok' && !c.info?.manageError" class="usage">Its tools work in chats; it offers no management page.</p>
            <details v-if="c.tools" class="int-tools" :open="toolsOpen[c.name]" @toggle="toolsOpen[c.name] = ($event.target as HTMLDetailsElement).open">
              <summary>Tools · {{ c.tools.status === 'ok' ? onCount(c.tools.tools) : statusWord(c.tools.status) }}</summary>
              <ServerTools :server="c.tools" />
            </details>
          </section>
        </section>
      </template>
    </div>
    <ServerDialog v-if="dialog" :name="dialog.name" @close="dialog = null" @saved="onSaved" />
  </section>
</template>
