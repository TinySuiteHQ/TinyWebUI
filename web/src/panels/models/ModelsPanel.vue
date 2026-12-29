<script setup lang="ts">
import type { ConnectorTestReply } from '../../../../shared/api.ts';
/**
 * Models: the connections and the models each serves, with a page per thing
 * opened from them. All of it edits the shared settings draft, so moving to
 * Model defaults or Chat behaviour and back keeps the edits, and one Save
 * writes them all.
 */
import { computed, ref, watch } from 'vue';
import { api } from '../../core/api.ts';
import type { ProviderHealthReply } from '../../../../shared/api.ts';
import Icon from '../../ui/Icon.vue';
import { useChat } from '../../stores/chat.ts';
import { PANEL } from '../../stores/panels.ts';
import { usePanel } from '../usePanel.ts';
import { connectorDraft, modelDraft, type ConnectorDraft, type ModelDraft } from '../settings/draft.ts';
import { useSettingsDraft } from '../settings/draft_store.ts';
import SettingsHead from '../settings/SettingsHead.vue';
import SaveBar from '../settings/SaveBar.vue';
import ModelsHome from './ModelsHome.vue';
import ConnectorEditor from './ConnectorEditor.vue';
import ModelEditor from './ModelEditor.vue';
import { discoverInto } from './discover.ts';

type View = 'home' | 'endpoint' | 'connector' | 'model';

const store = useSettingsDraft();
const draft = computed(() => store.draft);
const { locked, why } = store;
// Someone who may only look sees the catalog with every control off.
const catalogLocked = computed(() => store.catalogLocked || store.readOnly);

const view = ref<View>('home');
const editing = ref<ConnectorDraft | ModelDraft | null>(null);
const testMsg = ref('');
const discovering = ref(false);
const cardStatus = ref<Record<string, string>>({});
const cardDiscovering = ref('');
const health = ref<ProviderHealthReply>({ enabled: false, intervalMs: 3000, catalogRevision: 0, providers: {} });
let healthTimer: ReturnType<typeof setTimeout> | undefined;
let healthOpen = false;
const content = ref<HTMLElement>();

const title = computed(() => {
  const e = editing.value;
  if (view.value === 'endpoint') return 'Default connection';
  if (view.value === 'connector' && e) return e.label || e.id || 'New connection';
  if (view.value === 'model' && e) return e.label || e.id || 'New model';
  return 'Models';
});

function show(next: View, item: ConnectorDraft | ModelDraft | null = null) {
  view.value = next;
  editing.value = item;
  testMsg.value = '';
  if (content.value) content.value.scrollTop = 0;
}

/** Esc and Back: one page up, or false when already at the top. */
function back(): boolean {
  if (view.value === 'home') return false;
  show('home');
  return true;
}

function newConnector() {
  const c = connectorDraft();
  draft.value?.connectors.push(c);
  show('connector', c);
}

function newModel(connector: string) {
  const d = draft.value;
  if (!d) return;
  // Without a default connection a model needs one to be served from: the first there is.
  const cid = connector || (d.defaultEndpoint ? '' : d.connectors[0]?.id.trim() || '');
  const m = modelDraft(cid ? { connector: cid, discovered: false } : { discovered: false });
  d.models.push(m);
  show('model', m);
}

function removeEditing() {
  const d = draft.value;
  const e = editing.value;
  if (!d || !e) return;
  d.connectors = d.connectors.filter((c) => c !== e);
  d.models = d.models.filter((m) => m !== e);
  show('home');
}

// Discard, a save or a reload replaces the draft wholesale; an editor still
// bound to the old one would take edits that go nowhere. Follow the item into
// the new draft by its id, or go back to the list when it is not there (an
// unsaved one that was discarded).
watch(() => store.draft, (d) => {
  const e = editing.value;
  if (!d || !e) return;
  const id = e.id.trim();
  const next = view.value === 'connector'
    ? d.connectors.find((c) => c.id.trim() === id)
    : d.models.find((m) => m.id.trim() === id);
  if (id && next) editing.value = next;
  else show('home');
});

async function testDefault() {
  testMsg.value = 'testing…';
  try {
    const out = await api.post<ConnectorTestReply>('/api/connectors/test', { id: 'default', baseUrl: draft.value?.form.baseUrl.trim(), apiKey: draft.value?.form.apiKey });
    testMsg.value = out.ok ? `reachable${out.models != null ? ` · ${out.models} models` : ''}` : out.error || `status ${out.status}`;
  } catch (err) { testMsg.value = err.message; }
}

async function discoverDefault() {
  if (!draft.value) return;
  discovering.value = true;
  testMsg.value = 'listing models…';
  try {
    const result = await discoverInto(draft.value, {
      connector: '', id: 'default', baseUrl: draft.value.form.baseUrl, apiKey: draft.value.form.apiKey
    });
    testMsg.value = result.message;
    if (!result.ok) return;
    testMsg.value = 'saving…';
    if (await store.save()) { back(); return; }
    testMsg.value = result.message;
  } catch (err) { testMsg.value = err.message; }
  finally { discovering.value = false; }
}

/** Discover from a card: merge the endpoint's list, then save without leaving Models. */
async function discoverCard(item: ConnectorDraft | null) {
  if (!draft.value || cardDiscovering.value) return;
  const key = item ? `connector:${item.id.trim() || item.key}` : 'default';
  const id = item?.id.trim() || '';
  if (item && !id) return;
  cardDiscovering.value = key;
  cardStatus.value = { ...cardStatus.value, [key]: 'listing models…' };
  try {
    const result = await discoverInto(draft.value, item
      ? { connector: id, id, baseUrl: item.baseUrl, apiKey: item.apiKey }
      : { connector: '', id: 'default', baseUrl: draft.value.form.baseUrl, apiKey: draft.value.form.apiKey });
    cardStatus.value = { ...cardStatus.value, [key]: result.message };
    if (!result.ok) return;
    cardStatus.value = { ...cardStatus.value, [key]: 'saving…' };
    await store.save();
    cardStatus.value = { ...cardStatus.value, [key]: result.message };
  } catch (err) {
    cardStatus.value = { ...cardStatus.value, [key]: err.message };
  } finally {
    cardDiscovering.value = '';
  }
}

function stopHealth() {
  if (healthTimer) { clearTimeout(healthTimer); healthTimer = undefined; }
}

function scheduleHealth(ms = 3000) {
  if (!healthOpen || healthTimer) return;
  healthTimer = setTimeout(() => {
    healthTimer = undefined;
    void refreshHealth();
  }, ms);
}

/** The server's background heartbeat result; poll only while this page is open. */
async function refreshHealth() {
  stopHealth();
  try {
    const out = await api.get<ProviderHealthReply>('/api/connectors/health');
    if (!healthOpen) return;
    const catalogMoved = out.enabled && out.catalogRevision !== health.value.catalogRevision;
    health.value = out;
    // A background discovery can add or prune models while the page is open.
    // Reload the draft when nothing is being edited; unsaved edits still win
    // and the normal Save clash check protects them.
    if (catalogMoved) void store.open();
    if (out.enabled) scheduleHealth(out.intervalMs || 3000);
  } catch {
    scheduleHealth();
  }
}

const { isOpen } = usePanel(PANEL.MODELS, {
  // Each visit starts on the list; edits in progress are kept by the draft, not by the view.
  onOpen: () => {
    show('home');
    healthOpen = true;
    void refreshHealth();
    return store.open();
  },
  onClose: ({ swapping }) => {
    healthOpen = false;
    stopHealth();
    if (!swapping) useChat().focusTick++;
  },
  onEscape: back,
  canClose: store.canClose
});
</script>

<template>
  <section :id="PANEL.MODELS" class="set-panel" :class="{ open: isOpen }" aria-label="Models">
    <SettingsHead :title="title" :back="view !== 'home'" @back="back" />
    <div v-if="draft" ref="content" class="settings-content">
      <ModelsHome v-if="view === 'home'" :draft="draft" :catalog-locked="catalogLocked" :model-locked="locked('model')"
                  :discover-status="cardStatus" :discovering-key="cardDiscovering"
                  :health="health.providers" :health-enabled="health.enabled"
                  @endpoint="show('endpoint')" @connector="show('connector', $event)" @model="show('model', $event)"
                  @add-model="newModel" @add-connector="newConnector" @discover="discoverCard" />

      <section v-else-if="view === 'endpoint'" class="set-group">
        <header><h3>Connection</h3><p>The OpenAI-compatible API used by every model that does not name a connection.</p></header>
        <div class="set-grid">
          <div class="span-2"><label for="baseUrl">API URL</label>
            <input id="baseUrl" v-model="draft.form.baseUrl" spellcheck="false" placeholder="http://localhost:11434/v1" :disabled="locked('baseUrl')" :title="why('baseUrl')"></div>
          <div class="span-2"><label for="apiKey">API key</label>
            <!-- new-password, not off: browsers ignore off on password fields and fill in the saved login. -->
            <input id="apiKey" v-model="draft.form.apiKey" type="password" autocomplete="new-password" spellcheck="false" :disabled="locked('apiKey')" :title="why('apiKey')"
                   :placeholder="draft.defaultKey.set ? `set (…${draft.defaultKey.hint}) — blank keeps it` : 'optional'">
            <small>{{ draft.defaultKey.set ? 'Write-only. Blank keeps the current key.' : 'Optional: leave blank for a server that needs none.' }}</small></div>
          <div class="cfg-actions span-2"><button type="button" :disabled="locked('baseUrl') || discovering" @click="testDefault">Test connection</button><button type="button" class="primary with-icon" :disabled="locked('baseUrl') || discovering" @click="discoverDefault">Discover models<Icon name="arrowRight" /></button><span class="head-status">{{ testMsg }}</span></div>
        </div>
      </section>

      <ConnectorEditor v-else-if="view === 'connector' && editing" :key="editing.key" :draft="draft" :connector="editing as ConnectorDraft"
                       :locked="catalogLocked" @remove="removeEditing" @add-model="newModel" @done="back" />
      <ModelEditor v-else-if="view === 'model' && editing" :key="editing.key" :draft="draft" :model="editing as ModelDraft"
                   :locked="catalogLocked" @remove="removeEditing" />
    </div>
    <SaveBar />
  </section>
</template>
