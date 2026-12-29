<script setup lang="ts">
import type { ModelsReply } from '../../../../shared/api.ts';
/**
 * Making or changing an assistant: its face and name, who it is (the
 * prompt), the model it answers with, the tools it may use (out of the
 * person's own), which calls wait for approval, which memory it uses, what it
 * may search and who may search it, how it writes, and its daily check-in. Anything left at
 * its default follows the workspace's assistant settings. A save sends only
 * what changed; a new one opens its thread.
 */
import { computed, onMounted, reactive, ref } from 'vue';
import { api } from '../../core/api.ts';
import { useAssistant } from '../../stores/assistant.ts';
import {
  AVATAR_COLORS, APPROVAL_PRESETS, DEFAULT_ASSISTANT_PROMPT, DEFAULT_CHAT_SEARCH,
  isCustomColor, type ApprovalPreset, type AssistantAvatar, type AssistantDef, type AvatarColor, type AvatarKind, type CustomColor, type MemoryMode
} from '../../../../shared/assistant.ts';
import type { AssistantDetailReply, AssistantMemoryReply, AssistantToolsReply } from '../../../../shared/api.ts';
import Modal from '../../ui/Modal.vue';
import MultiPick from '../../ui/MultiPick.vue';
import PersonaAvatar from './PersonaAvatar.vue';
import IntegrationView from '../IntegrationView.vue';
import Icon from '../../ui/Icon.vue';

const props = defineProps<{ id: string | null }>();
const emit = defineEmits<{ close: [], saved: [id: string] }>();
const assistants = useAssistant();

const loading = ref(true);
const saving = ref(false);
const error = ref('');
const original = ref<AssistantDetailReply | null>(null);
const catalog = ref<{ id: string, name: string }[]>([]);
const tools = ref<AssistantToolsReply>({ servers: [], builtins: [] });
/** Whether that list could be read: until then nothing picked can be called missing. */
const toolsRead = ref(false);
const armed = ref(false);

const builtin = computed(() => Boolean(original.value?.builtin));
const editable = computed(() => !original.value || original.value.editable);
const naturalApproval = computed<ApprovalPreset>(() => (builtin.value ? 'browse' : 'workspace'));

type Tri = 'default' | 'on' | 'off';
const form = reactive({
  name: '', description: '', prompt: '', model: '',
  kind: 'emoji' as AvatarKind, emoji: '🤖', image: '', color: 'blue' as AvatarColor,
  toolsAll: true, picked: new Set<string>(),
  approval: 'workspace' as ApprovalPreset, memory: 'shared' as MemoryMode,
  searchChats: DEFAULT_CHAT_SEARCH.chats, searchAssistants: DEFAULT_CHAT_SEARCH.assistants, searchable: false,
  replyPass: 'default' as Tri, noEmDashes: 'default' as Tri, screenshots: 'default' as Tri,
  checkIn: 'off' as Tri, checkInTime: '09:00', checkInPrompt: '',
  shared: false
});

const avatar = computed<AssistantAvatar>(() => ({
  kind: form.kind, color: form.color,
  ...(form.kind === 'emoji' ? { emoji: form.emoji } : {}), ...(form.kind === 'image' ? { image: form.image } : {})
}));

/** The colour of their own, remembered while the dialog is open: a palette colour picked over it does not lose it. */
const ownColor = ref<CustomColor | null>(null);
/** Before the picker opens: it starts from their own colour, else from the palette one that is picked. */
function openColor(e: Event) {
  const input = e.target as HTMLInputElement;
  if (ownColor.value) form.color = ownColor.value;
  else input.value = getComputedStyle(input).getPropertyValue('--persona').trim();
}
function pickColor(e: Event) {
  const value = (e.target as HTMLInputElement).value;
  if (isCustomColor(value)) form.color = ownColor.value = value;
}

const APPROVAL_WORDS: Record<ApprovalPreset, string> = {
  browse: 'Browse freely, ask before typing into a page',
  'ask-writes': 'Ask before anything that changes something',
  'ask-all': 'Ask before every tool call',
  workspace: 'As the workspace decides',
  never: 'Never ask'
};
const approvals = computed(() => APPROVAL_PRESETS.filter((p) => p !== 'never' || assistants.canShare || form.approval === 'never'));
const apart = computed(() => tools.value.servers.filter((s) => s.ownMemory).map((s) => s.name));
const memoryServers = computed(() => tools.value.servers.filter((s) => s.memory).map((s) => s.name));
/** What the memory choice comes to here: its own needs a server that can keep it apart. */
const memoryUsed = computed<MemoryMode>(() => (form.memory === 'own' && !apart.value.length ? 'shared' : form.memory));
const MEMORY_WORDS: Record<MemoryMode, { title: string, summary: string }> = {
  shared: { title: 'Shared memory', summary: 'Uses shared memory.' },
  own: { title: 'Own memory', summary: 'Keeps its own memory.' },
  none: { title: 'No memory', summary: 'Has no long-term memory.' }
};

/** Its picked tools leave the search out, so the two search settings change nothing. */
const noSearchTool = computed(() => !form.toolsAll && !form.picked.has('search_chats'));
/** The access that results, in words: the settings only make sense together. */
const accessSummary = computed(() => {
  const found = noSearchTool.value ? [] : [form.searchChats && 'your ordinary chats', form.searchAssistants && 'other assistants that allow it'].filter(Boolean);
  const search = found.length ? `Can search ${found.join(' and ')}.` : 'Cannot search your other conversations.';
  return `${MEMORY_WORDS[memoryUsed.value].summary} ${search} ${form.searchable ? 'Chats and assistants with permission can search this conversation.' : 'Nothing else can search this conversation.'}`;
});

function fill(d: AssistantDef) {
  form.name = d.name;
  form.description = d.description ?? '';
  form.prompt = d.prompt ?? '';
  form.model = d.model ?? '';
  const a = d.avatar ?? { kind: 'emoji', emoji: '🤖' };
  form.kind = a.kind; form.color = a.color ?? 'slate'; form.emoji = a.emoji ?? '🤖';
  if (isCustomColor(a.color)) ownColor.value = a.color;
  form.image = a.image ?? '';
  form.toolsAll = d.tools == null;
  form.picked = new Set(d.tools ?? []);
  form.approval = d.approval ?? naturalApproval.value;
  form.memory = d.memory ?? 'shared';
  const search = { ...DEFAULT_CHAT_SEARCH, ...d.chatSearch };
  form.searchChats = search.chats; form.searchAssistants = search.assistants;
  form.searchable = d.searchable === true;
  const tri = (v: boolean | null | undefined): Tri => (v === true ? 'on' : v === false ? 'off' : 'default');
  form.replyPass = tri(d.replyPass); form.noEmDashes = tri(d.noEmDashes); form.screenshots = tri(d.screenshots);
  form.checkIn = d.checkIn ? 'on' : d.checkIn === undefined && builtin.value ? 'default' : 'off';
  form.checkInTime = d.checkIn?.time ?? '09:00';
  form.checkInPrompt = d.checkIn?.prompt ?? '';
}

/** The form as a definition: whatever is at its default is left out, so it keeps following the workspace. */
function toDef(): AssistantDef {
  const d: AssistantDef = { name: form.name.trim(), avatar: avatar.value };
  if (form.description.trim()) d.description = form.description.trim();
  if (form.prompt.trim()) d.prompt = form.prompt;
  if (form.model) d.model = form.model;
  if (!form.toolsAll) d.tools = [...form.picked];
  if (form.approval !== naturalApproval.value) d.approval = form.approval;
  if (form.memory !== 'shared') d.memory = form.memory;
  if (form.searchChats !== DEFAULT_CHAT_SEARCH.chats || form.searchAssistants !== DEFAULT_CHAT_SEARCH.assistants) {
    d.chatSearch = { chats: form.searchChats, assistants: form.searchAssistants };
  }
  if (form.searchable) d.searchable = true;
  const tri = (v: Tri) => (v === 'on' ? true : v === 'off' ? false : undefined);
  for (const k of ['replyPass', 'noEmDashes', 'screenshots'] as const) { const v = tri(form[k]); if (v !== undefined) d[k] = v; }
  if (form.checkIn === 'on') d.checkIn = { time: form.checkInTime, ...(form.checkInPrompt.trim() ? { prompt: form.checkInPrompt.trim() } : {}) };
  else if (form.checkIn === 'off' && builtin.value) d.checkIn = null;
  return d;
}

/** What changed since it was opened: a field that went back to its default is sent as null. */
function patchOf(before: AssistantDef, after: AssistantDef): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof AssistantDef>;
  for (const k of keys) if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) out[k] = after[k] === undefined ? null : after[k];
  return out;
}

/* ---------- tools ---------- */

const serverOn = (name: string) => form.picked.has(name);
const toolOn = (server: string, tool: string) => form.picked.has(server) || form.picked.has(tool);
function toggleServer(name: string, on: boolean) {
  const server = tools.value.servers.find((s) => s.name === name);
  for (const t of server?.tools ?? []) form.picked.delete(t.name);
  if (on) form.picked.add(name); else form.picked.delete(name);
}
function toggleTool(server: string, tool: string, on: boolean) {
  const all = tools.value.servers.find((s) => s.name === server)?.tools.map((t) => t.name) ?? [];
  if (form.picked.has(server)) {
    // The whole server was on: it becomes each of its tools but this one.
    form.picked.delete(server);
    for (const t of all) if (t !== tool) form.picked.add(t);
    return;
  }
  if (on) form.picked.add(tool); else form.picked.delete(tool);
  if (all.length && all.every((t) => form.picked.has(t))) toggleServer(server, true);
}
const countOn = (server: string) => {
  const s = tools.value.servers.find((x) => x.name === server);
  if (!s) return 0;
  return form.picked.has(server) ? s.tools.length : s.tools.filter((t) => form.picked.has(t.name)).length;
};
// The servers it has something of, and anything picked that is not available to this person now.
const serverOptions = computed(() => tools.value.servers.map((s) => ({ value: s.name, note: `${s.tools.length} ${s.tools.length === 1 ? 'tool' : 'tools'}` })));
const pickedServers = computed(() => {
  const known = new Set([...tools.value.servers.flatMap((s) => [s.name, ...s.tools.map((t) => t.name)]), ...tools.value.builtins.map((b) => b.name)]);
  return [...tools.value.servers.map((s) => s.name).filter((n) => countOn(n) || serverOn(n)), ...[...form.picked].filter((n) => !known.has(n))];
});
function pickServers(next: string[]) {
  for (const n of pickedServers.value) if (!next.includes(n)) toggleServer(n, false);
  for (const n of next) if (!pickedServers.value.includes(n)) toggleServer(n, true);
}
function toggleBuiltin(name: string, on: boolean) { if (on) form.picked.add(name); else form.picked.delete(name); }

/* ---------- picture ---------- */

const fileEl = ref<HTMLInputElement>();
/** A picture as a 128px square (cropped to its middle), small enough to ride in the list. */
async function onPicture() {
  const file = fileEl.value?.files?.[0];
  if (!file) return;
  try {
    const bmp = await createImageBitmap(file);
    const side = Math.min(bmp.width, bmp.height);
    const canvas = document.createElement('canvas');
    canvas.width = 128; canvas.height = 128;
    canvas.getContext('2d')!.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 128, 128);
    let url = canvas.toDataURL('image/webp', 0.85);
    // A browser without a webp encoder answers with png.
    if (!url.startsWith('data:image/webp')) url = canvas.toDataURL('image/png');
    form.image = url;
    form.kind = 'image';
    error.value = '';
  } catch { error.value = 'That picture could not be read. Try a png, jpeg or webp.'; }
  if (fileEl.value) fileEl.value.value = '';
}

/* ---------- load and save ---------- */

// The form as it was opened, to tell whether closing would lose anything.
const opened = ref('');
const dirty = computed(() => editable.value && !loading.value && !saving.value && JSON.stringify(toDef()) !== opened.value);
const modal = ref<InstanceType<typeof Modal>>();

onMounted(async () => {
  try {
    const [found, toolList, models] = await Promise.all([
      props.id ? assistants.detail(props.id) : Promise.resolve(null),
      assistants.tools().then((t) => { toolsRead.value = true; return t; }).catch(() => ({ servers: [], builtins: [] } as AssistantToolsReply)),
      api.get<ModelsReply>('/api/models').catch(() => ({ models: [], catalog: false }))
    ]);
    tools.value = toolList;
    catalog.value = models.catalog ? (models.models || []).map((m) => ({ id: m.id, name: m.name || m.id })) : [];
    original.value = found;
    if (found) fill(found.def);
    else form.color = AVATAR_COLORS[1 + Math.floor(Math.random() * (AVATAR_COLORS.length - 1))]!;
  } catch (err) { error.value = `Could not load it (${err.message})`; }
  opened.value = JSON.stringify(toDef());
  loading.value = false;
});

const title = computed(() => (props.id ? (editable.value ? `Edit ${original.value?.name ?? 'assistant'}` : original.value?.name ?? 'Assistant') : 'New assistant'));
const subtitle = computed(() => (builtin.value ? 'Built in. What you leave at its default follows the workspace\'s assistant settings.'
  : original.value?.fromConfig ? 'Shared with everyone, and set in the config file: change it there.'
    : original.value?.shared ? 'Shared with everyone in this workspace.'
      : props.id ? 'Yours: only you see it.' : 'A persona to talk to, in a thread of its own.'));

async function save() {
  error.value = '';
  if (!form.name.trim()) { error.value = 'Give it a name.'; return; }
  if (form.kind === 'image' && !form.image) { error.value = 'Pick a picture, or another kind of avatar.'; return; }
  saving.value = true;
  try {
    const def = toDef();
    if (original.value) {
      const patch = patchOf(original.value.def, def);
      if (Object.keys(patch).length) await assistants.update(original.value.id, patch);
      emit('saved', original.value.id);
    } else {
      const made = await assistants.create(def, form.shared);
      emit('saved', made.id);
    }
  } catch (err) { error.value = err.message; }
  saving.value = false;
}

/* ---------- its own memory: looking through it, and what happens to it on delete ---------- */

const memories = ref<AssistantMemoryReply['servers'] | null>(null);
const memoryBusy = ref(false);
const viewing = ref(false);
/** Its memories go with it, or stay: asked only when it has some, and never answered for the person. */
const fate = ref<'delete' | 'keep' | null>(null);
/** How many it has, null when a server could not say. */
const remembered = computed(() => (memories.value ?? []).reduce<number | null>((sum, s) => (sum === null || s.count === null ? null : sum + s.count), 0));
const memoryViews = computed(() => (memories.value ?? []).flatMap((s) => s.views.filter((v) => v.kind === 'table').map((view) => ({ server: s.name, view }))));
const memoryBase = (server: string, view: string) => {
  const enc = encodeURIComponent;
  return `/api/assistants/${enc(original.value!.id)}/memory/${enc(server)}/views/${enc(view)}`;
};

async function readMemories() {
  if (!original.value || memoryBusy.value) return;
  memoryBusy.value = true;
  try { memories.value = (await assistants.memory(original.value.id)).servers; }
  catch (err) { memories.value = [{ name: '', count: null, views: [], error: err.message }]; }
  memoryBusy.value = false;
}
async function viewMemories() { viewing.value = true; await readMemories(); }

async function remove() {
  if (!original.value) return;
  if (!armed.value) { await readMemories(); armed.value = true; return; }
  saving.value = true;
  try { await assistants.remove(original.value.id, { memories: fate.value === 'delete' }); emit('close'); }
  catch (err) { error.value = err.message; }
  saving.value = false;
}

function revealInvalid(event: Event) {
  const section = event.target instanceof HTMLElement ? event.target.closest('details') : null;
  if (section) section.open = true;
}

async function exportIt() {
  if (!original.value) return;
  try { await api.download(`/api/assistants/${encodeURIComponent(original.value.id)}/export`, 'assistant.json'); }
  catch (err) { error.value = `Could not export it (${err.message})`; }
}
</script>

<template>
  <Modal id="assistantDialog" ref="modal" :dirty="dirty" class="assistant-dialog" labelledby="assistantDialogTitle" icon="tiny" :title="title" :subtitle="subtitle" @close="emit('close')">
    <!-- Beside the form, not in it: the view has a form and a search box of its own. -->
    <div v-if="viewing" class="modal-body assistant-memories">
      <button type="button" class="int-back-row with-icon" @click="viewing = false"><Icon name="arrowLeft" />Back to {{ original?.name }}</button>
      <p v-if="memoryBusy" class="field-hint">Loading…</p>
      <template v-else>
        <p v-for="s in memories?.filter((x) => x.error)" :key="s.name" class="int-error">Could not read its memories: {{ s.error }}</p>
        <p v-if="!memoryViews.length && !memories?.some((s) => s.error)" class="empty">{{ remembered === 0 ? 'It has not remembered anything yet.' : 'This memory server has no page to show them on.' }}</p>
        <IntegrationView v-for="m in memoryViews" :key="`${m.server}/${m.view.id}`" :view="m.view" :base="memoryBase(m.server, m.view.id)" />
      </template>
    </div>
    <form v-show="!viewing" class="modal-body assistant-form" @submit.prevent="save" @invalid.capture="revealInvalid">
      <p v-if="loading" class="field-hint">Loading…</p>
      <fieldset v-else :disabled="!editable || saving" class="assistant-fields">
        <!-- Who it is -->
        <section class="assistant-section">
          <div class="assistant-identity">
            <PersonaAvatar class="assistant-preview" :avatar="avatar" still />
            <div class="assistant-identity-fields">
              <div class="field">
                <label class="field-label" for="assistantName">Name</label>
                <input id="assistantName" v-model="form.name" maxlength="40" autocomplete="off" placeholder="e.g. Chef, Coach, Scout" required>
              </div>
              <div class="field">
                <label class="field-label" for="assistantDescription">What it is for <span class="field-optional">optional</span></label>
                <input id="assistantDescription" v-model="form.description" maxlength="200" autocomplete="off" placeholder="Shown under its name in the list">
              </div>
            </div>
          </div>
          <div class="field">
            <span id="assistantAvatarLabel" class="field-label">Avatar</span>
            <div class="assistant-avatar-row" role="radiogroup" aria-labelledby="assistantAvatarLabel">
              <label class="choice-chip"><input v-model="form.kind" type="radio" value="tiny"><span>Bunny</span></label>
              <label class="choice-chip"><input v-model="form.kind" type="radio" value="emoji"><span>Emoji</span></label>
              <label class="choice-chip"><input v-model="form.kind" type="radio" value="image"><span>Picture</span></label>
              <input v-if="form.kind === 'emoji'" v-model="form.emoji" class="assistant-emoji" maxlength="16" aria-label="Emoji" autocomplete="off">
              <button v-if="form.kind === 'image'" type="button" @click="fileEl?.click()">{{ form.image ? 'Change picture' : 'Choose picture' }}</button>
              <input ref="fileEl" type="file" accept="image/png,image/jpeg,image/webp" hidden @change="onPicture">
            </div>
            <div class="assistant-colors" role="radiogroup" aria-label="Colour">
              <label v-for="c in AVATAR_COLORS" :key="c" class="assistant-color" :class="`persona-c-${c}`" :title="c">
                <input v-model="form.color" type="radio" :value="c" :aria-label="c"><span />
              </label>
              <label class="assistant-color assistant-color-own" :class="[isCustomColor(form.color) ? 'picked' : `persona-c-${form.color}`, { set: ownColor }]"
                     :style="ownColor ? { '--own': ownColor } : undefined" title="Your own colour">
                <input type="color" :value="ownColor ?? '#8c94a3'" aria-label="Your own colour" @click="openColor" @input="pickColor"><span><Icon v-if="!ownColor" name="plus" size=".875rem" /></span>
              </label>
            </div>
          </div>
          <div class="field">
            <label class="field-label" for="assistantPrompt">Who it is</label>
            <textarea id="assistantPrompt" v-model="form.prompt" rows="6" maxlength="20000"
                      :placeholder="builtin ? DEFAULT_ASSISTANT_PROMPT : 'e.g. You are a patient Italian chef. Suggest recipes from what I have, in metric units.'" />
            <p class="field-hint">Added to the system prompt in its thread.
              {{ builtin ? 'Empty uses the workspace\'s persona for Tiny.' : 'It already knows to write like a messenger, react and keep it short.' }}</p>
          </div>
          <details v-if="catalog.length" class="assistant-section">
            <summary>Model <span class="meta">{{ catalog.find((item) => item.id === form.model)?.name || form.model || 'Default' }}</span></summary>
            <div class="field">
              <label class="field-label" for="assistantModel">Model</label>
              <select id="assistantModel" v-model="form.model">
                <option value="">Default (the workspace's, else the one picked in the composer)</option>
                <option v-for="m in catalog" :key="m.id" :value="m.id">{{ m.name }}</option>
                <option v-if="form.model && !catalog.some((m) => m.id === form.model)" :value="form.model">{{ form.model }} (not available to you)</option>
              </select>
            </div>
          </details>
          <label v-if="!id && assistants.canShare" class="choice">
            <input v-model="form.shared" type="checkbox">
            <span><b>Share with everyone</b><small>Everyone in this workspace sees it and gets a thread of their own with it. Only people who may change the workspace can edit it.</small></span>
          </label>
        </section>

        <!-- What it can do -->
        <details class="assistant-section">
          <summary><span>Tools and permissions</span> <span class="meta">{{ form.toolsAll ? 'All available' : 'Selected tools' }}</span></summary>
          <div class="assistant-tools-mode" role="radiogroup" aria-label="Tools">
            <label class="choice"><input v-model="form.toolsAll" type="radio" :value="true"><span><b>Everything you can use</b><small>Including tools added later.</small></span></label>
            <label class="choice"><input v-model="form.toolsAll" type="radio" :value="false"><span><b>Only these</b><small>The basics (asking you, tasks, reading attachments) always stay.</small></span></label>
          </div>
          <MultiPick v-if="!form.toolsAll" :model-value="pickedServers" :options="serverOptions" :disabled="!editable" :complete="toolsRead"
                     label="MCP servers it can use" placeholder="Search servers…" missing="Not available to you right now" @update:model-value="pickServers" />
          <div v-if="!form.toolsAll" class="assistant-tools">
            <p v-if="!form.picked.size" class="field-hint">Nothing picked: it has only the basics.</p>
            <details v-for="s in tools.servers.filter((x) => pickedServers.includes(x.name))" :key="s.name" class="assistant-server">
              <summary>
                <input type="checkbox" :checked="serverOn(s.name)" :indeterminate.prop="!serverOn(s.name) && countOn(s.name) > 0"
                       :aria-label="`All of ${s.name}`" @click.stop @change="toggleServer(s.name, ($event.target as HTMLInputElement).checked)">
                <span class="assistant-server-name">{{ s.name }}</span>
                <span class="assistant-server-count">{{ countOn(s.name) }}/{{ s.tools.length }}</span>
              </summary>
              <label v-for="t in s.tools" :key="t.name" class="assistant-tool">
                <input type="checkbox" :checked="toolOn(s.name, t.name)" @change="toggleTool(s.name, t.name, ($event.target as HTMLInputElement).checked)">
                <span><code>{{ t.name.slice(s.name.length + 2) || t.name }}</code><small v-if="t.description">{{ t.description }}</small></span>
              </label>
            </details>
            <div class="assistant-builtins">
              <label v-for="b in tools.builtins" :key="b.name" class="assistant-tool">
                <input type="checkbox" :checked="form.picked.has(b.name)" @change="toggleBuiltin(b.name, ($event.target as HTMLInputElement).checked)">
                <span><code>{{ b.name }}</code><small v-if="b.description">{{ b.description }}</small></span>
              </label>
            </div>
          </div>
          <div class="field">
            <label class="field-label" for="assistantApproval">Approval</label>
            <select id="assistantApproval" v-model="form.approval">
              <option v-for="p in approvals" :key="p" :value="p">{{ APPROVAL_WORDS[p] }}</option>
            </select>
            <p class="field-hint">Which of its tool calls wait for you. Tools that change the app itself (MCP servers, assistants) always ask.</p>
          </div>
        </details>
        <details class="assistant-section assistant-privacy">
          <summary>Memory &amp; privacy <span class="meta">{{ MEMORY_WORDS[memoryUsed].title }}, {{ form.searchable ? 'searchable' : 'private' }}</span></summary>
          <div class="field">
            <span id="assistantMemoryLabel" class="field-label">Memory store</span>
            <div role="radiogroup" aria-labelledby="assistantMemoryLabel" class="assistant-tools-mode">
              <label class="choice"><input v-model="form.memory" type="radio" value="shared"><span><b>Shared</b><small>Uses your personal long-term memories.</small></span></label>
              <label class="choice"><input v-model="form.memory" type="radio" value="own"><span><b>Its own</b><small>Keeps separate long-term memories.</small></span></label>
              <label class="choice"><input v-model="form.memory" type="radio" value="none"><span><b>None</b><small>Does not use long-term memory.</small></span></label>
            </div>
            <p v-if="form.memory === 'own'" class="field-hint">{{ apart.length ? `Kept apart on ${apart.join(', ')}.` : 'Separate memory is not available here: no connected server can keep it apart, so it uses the shared one.' }}</p>
            <p v-else-if="form.memory === 'none'" class="field-hint">{{ memoryServers.length ? `It is not given the tools of ${memoryServers.join(', ')}.` : 'No connected server is known to hold memories, so this changes nothing now.' }}</p>
          </div>
          <div class="field">
            <span id="assistantSearchLabel" class="field-label">Chat history</span>
            <div role="group" aria-labelledby="assistantSearchLabel" class="assistant-tools-mode">
              <label class="choice"><input v-model="form.searchChats" type="checkbox"><span><b>Search my chats</b><small>Can look up your ordinary conversations.</small></span></label>
              <label class="choice"><input v-model="form.searchAssistants" type="checkbox"><span><b>Search other assistants</b><small>Can look up assistant conversations that permit searching.</small></span></label>
            </div>
            <p v-if="noSearchTool && (form.searchChats || form.searchAssistants)" class="field-hint">Its selected tools leave out <code>search_chats</code>, so it cannot search until you add it under Tools and permissions.</p>
          </div>
          <div class="field">
            <span id="assistantPrivacyLabel" class="field-label">Conversation privacy</span>
            <div role="group" aria-labelledby="assistantPrivacyLabel" class="assistant-tools-mode">
              <label class="choice"><input v-model="form.searchable" type="checkbox"><span><b>Allow others to search this conversation</b><small>Makes this thread available to chats and assistants with permission to search it.</small></span></label>
            </div>
            <p v-if="!form.searchable && memoryUsed === 'shared'" class="field-hint">This conversation is excluded from chat search. Information saved to shared memory remains available to other assistants.</p>
          </div>
          <p class="assistant-access" aria-live="polite">{{ accessSummary }}</p>
        </details>

        <!-- How it writes, and when it writes first -->
        <details class="assistant-section">
          <summary>Replies <span class="meta">{{ form.replyPass === 'on' ? 'Short replies' : form.replyPass === 'off' ? 'Full replies' : 'Workspace style' }}</span></summary>
          <div class="assistant-tri">
            <label for="assistantReplyPass">Short replies</label>
            <select id="assistantReplyPass" v-model="form.replyPass"><option value="default">Default</option><option value="on">Rewrite a long answer as a text</option><option value="off">Send the answer as written</option></select>
            <label for="assistantNoEmDashes">Em dashes</label>
            <select id="assistantNoEmDashes" v-model="form.noEmDashes"><option value="default">Default</option><option value="on">Never: replace them</option><option value="off">Leave as written</option></select>
            <label for="assistantScreenshots">Page screenshots</label>
            <select id="assistantScreenshots" v-model="form.screenshots"><option value="default">Default</option><option value="on">Show while browsing</option><option value="off">Don't show</option></select>
          </div>
        </details>
        <details class="assistant-section">
          <summary>Daily check-in <span class="meta">{{ form.checkIn === 'on' ? form.checkInTime : form.checkIn === 'off' ? 'Off' : 'Workspace default' }}</span></summary>
          <div class="field">
            <select id="assistantCheckIn" v-model="form.checkIn" aria-label="Daily check-in">
              <option v-if="builtin" value="default">The workspace's time</option>
              <option value="off">None</option>
              <option value="on">Every day at…</option>
            </select>
            <template v-if="form.checkIn === 'on'">
              <input id="assistantCheckInTime" v-model="form.checkInTime" type="time" aria-label="Check-in time" required>
              <textarea v-model="form.checkInPrompt" rows="2" maxlength="4000" aria-label="What to look for"
                        placeholder="What to look for (optional): e.g. new releases of the tools I use" />
            </template>
            <p class="field-hint">It messages you only when it finds something worth it. Changes apply to your thread; each person's check-in is an automation of their own.</p>
          </div>
        </details>
      </fieldset>
      <button v-if="original && apart.length && original.def.memory === 'own'" type="button" class="assistant-memories-open" @click="viewMemories">View its memories</button>
      <div v-if="armed && remembered !== 0" class="field">
        <span id="assistantFateLabel" class="field-label">{{ remembered === null ? 'It may have memories of its own' : `It has ${remembered} ${remembered === 1 ? 'memory' : 'memories'} of its own` }}</span>
        <div role="radiogroup" aria-labelledby="assistantFateLabel" class="assistant-tools-mode">
          <label class="choice"><input v-model="fate" type="radio" value="delete"><span><b>Delete them too</b><small>{{ original?.shared ? 'Everyone\'s memories with it, not only yours. ' : '' }}This can't be undone.</small></span></label>
          <label class="choice"><input v-model="fate" type="radio" value="keep"><span><b>Keep them</b><small>They stay on the memory server, but no page here shows them and nothing uses them.</small></span></label>
        </div>
      </div>
      <p v-if="error" class="organize-error" role="alert">{{ error }}</p>
      <div class="dialog-actions">
        <button v-if="original?.deletable" type="button" class="danger" :disabled="saving || memoryBusy || (armed && remembered !== 0 && !fate)" @click="remove">{{ armed ? 'Delete it' : 'Delete' }}</button>
        <button v-if="original" type="button" class="quiet" title="Save it as a file, to keep or to create again elsewhere" @click="exportIt">Export</button>
        <button type="button" @click="modal?.requestClose()">{{ editable ? 'Cancel' : 'Close' }}</button>
        <button v-if="editable" type="submit" class="primary" :disabled="saving || loading">{{ id ? 'Save' : 'Create' }}</button>
      </div>
    </form>
  </Modal>
</template>
