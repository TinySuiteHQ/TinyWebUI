<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { IMAGE_APPROVALS, IMAGE_OPTIONS, MAX_REFERENCES, type ImageOptionKey, imageCatalog, type ImageModel } from '../../../../shared/image_models.ts';
import ModelSource from './ModelSource.vue';
import { imageEndpoint, suggestedApi } from '../settings/image_draft.ts';
import { useAssistant } from '../../stores/assistant.ts';
import type { Draft } from '../settings/draft.ts';

const props = defineProps<{ draft: Draft; locked: boolean }>();
const assistants = useAssistant();
const catalog = computed(() => imageCatalog(props.draft.imageGeneration));
const active = ref(-1);
let editingDefault: ImageModel | undefined;
const modes = { generate: 'Generate only', both: 'Generate and edit', edit: 'Edit only' };
function mode(m: ImageModel) {
  return m.generate === false ? 'edit' : m.maxReferences ? 'both' : 'generate';
}
function setMode(m: ImageModel, value: string) {
  m.generate = value !== 'edit';
  m.maxReferences = value === 'generate' ? 0 : m.maxReferences || 1;
}
const approvals: Record<typeof IMAGE_APPROVALS[number],string> = {
  all: 'Every request', edits: 'Edits only', auto: 'Allow automatically'
};
const fields = (m: ImageModel) => IMAGE_OPTIONS.filter(f => m.api !== 'images' || m[f.key]?.length ||
  (f.key !== 'aspectRatios' && f.key !== 'resolutions'));
function add() {
  const cat = catalog.value;
  let id = 'image';
  for (let i=2; cat.models.some(m => m.id === id); i++) id = 'image-' + i;
  const connector = props.draft.defaultEndpoint ? '' : props.draft.connectors[0]?.id.trim() ?? '';
  const entry: ImageModel = { id, model: '', connector,
    api: suggestedApi(imageEndpoint(props.draft, connector)), enabled: true, generate: true, maxReferences: 0 };
  props.draft.imageGeneration = { ...cat, models: [...cat.models,entry], defaultModel: cat.models.length ? cat.defaultModel : id };
  active.value = cat.models.length;
  void nextTick(() => document.getElementById('imId' + cat.models.length)?.focus());
}
function remove(m: ImageModel) {
  const cat = catalog.value;
  props.draft.imageGeneration = { ...cat, defaultModel: cat.defaultModel === m.id ? '' : cat.defaultModel, models: cat.models.filter(x => x !== m) };
  active.value = -1;
}
function rename(m: ImageModel, id: string) {
  const g = props.draft.imageGeneration;
  if ((m.id && g.defaultModel === m.id) || (editingDefault === m && !g.defaultModel)) {
    g.defaultModel = id;
    editingDefault = id ? undefined : m;
  }
  m.id = id;
}
function changeDefault(m: ImageModel, key: ImageOptionKey, value: string) {
  if (value) (m.defaults ??= {})[key] = value;
  else if (m.defaults) delete m.defaults[key];
}
function setValues(m: ImageModel, field: typeof IMAGE_OPTIONS[number], raw: string) {
  const values = [...new Set(raw.split(',').map(v => v.trim()).filter(Boolean))];
  m[field.key] = values;
  if (!values.includes(m.defaults?.[field.option] ?? '')) changeDefault(m, field.option, '');
}
</script>

<template>
  <section class="set-group">
    <header><h3>Image models</h3><p>Choose which provider creates or edits pictures for chats and assistants.</p></header>
    <fieldset class="image-settings" :disabled="locked">
      <template v-if="!draft.imageGeneration.models && catalog.models.length">
        <p>{{ draft.imageGeneration.model }} · Generation only</p>
        <button type="button" @click="draft.imageGeneration = { ...catalog, approval: 'edits' }">Convert to catalog</button>
        <small>Save to replace the single model configuration. Editing stays off until you allow sources.</small>
      </template>
      <template v-else>
        <div v-if="catalog.models.length" class="set-grid">
          <div><label for="defaultPicture">Default image model</label>
            <select id="defaultPicture" :value="draft.imageGeneration.defaultModel ?? ''" @change="draft.imageGeneration.defaultModel = ($event.target as HTMLSelectElement).value">
              <option value="">Off</option>
              <option v-for="(m,i) in catalog.models" :key="i" :value="m.id">{{ m.label || m.id }}{{ m.enabled === false ? ' (disabled)' : '' }}</option>
            </select><small>Off disables image tools unless an assistant selects its own model.</small></div>
          <div><label for="imageApproval">Ask for approval</label>
            <select id="imageApproval" :value="catalog.approval" @change="draft.imageGeneration.approval = IMAGE_APPROVALS.find(v => v === ($event.target as HTMLSelectElement).value)">
              <option v-for="v in IMAGE_APPROVALS" :key="v" :value="v">{{ approvals[v] }}</option>
            </select><small>Edits send selected pictures to the image provider. Calls may cost money.</small></div>
        </div>
        <details v-for="(m,i) in catalog.models" :key="i" :open="active === i" class="image-entry settings-disclosure"
                 @toggle="($event.target as HTMLDetailsElement).open && (active = i)">
          <summary>
            <span class="entry-name">{{ m.id || 'New image model' }}{{ m.label ? ' · ' + m.label : '' }}
              <small>{{ m.model || 'Provider model required' }} · {{ m.connector || 'Default connection' }}</small>
            </span>
            <span class="entry-mode">{{ m.enabled === false ? 'Disabled' : modes[mode(m)] }}</span>
          </summary>
          <div class="set-grid">
            <div><label :for="'imId'+i">Image model ID</label>
              <input :id="'imId'+i" :value="m.id" required spellcheck="false" @input="rename(m,($event.target as HTMLInputElement).value.trim())">
              <small>Required. Assistants use this ID. Keep it stable after saving.</small></div>
            <div><label :for="'imLabel'+i">Display name</label>
              <input :id="'imLabel'+i" v-model="m.label" :placeholder="m.id || 'Optional'">
              <small>Optional. Show this name instead of the image model ID in menus.</small></div>
            <ModelSource :draft="draft" :model="m" :index="i" :locked="locked" @select="m.model = $event" />
            <div><label :for="'imMode'+i">Image tools</label>
              <select :id="'imMode'+i" :value="mode(m)" @change="setMode(m, ($event.target as HTMLSelectElement).value)">
                <option v-for="(label,key) in modes" :key="key" :value="key">{{ label }}</option>
              </select><small>Allow only the operations this model supports.</small></div>
            <div v-if="mode(m) !== 'generate'"><label :for="'imRefs'+i">Maximum source images</label>
              <select :id="'imRefs'+i" v-model.number="m.maxReferences">
                <option v-for="n in MAX_REFERENCES" :key="n" :value="n">{{ n }}</option>
              </select><small>How many images the provider accepts in one edit.</small></div>
            <div><label :for="'imEnabled'+i">Enabled</label>
              <span class="set-switch"><input :id="'imEnabled'+i" type="checkbox" role="switch" :checked="m.enabled !== false" @change="m.enabled = ($event.target as HTMLInputElement).checked"><span class="switch-track" /></span>
              <small>Turn off to keep these settings without offering the model.</small></div>
          </div>
          <details class="settings-disclosure">
            <summary>Output options</summary>
            <p>List supported values separated by commas. Leave blank for provider defaults.</p>
            <div class="set-grid">
              <template v-for="f in fields(m)" :key="f.key">
                <div><label :for="f.key+i">{{ f.label }}</label>
                  <input :id="f.key+i" :value="m[f.key]?.join(', ')" @change="setValues(m, f, ($event.target as HTMLInputElement).value)">
                  <small>{{ f.hint }}</small></div>
                <div v-if="m[f.key]?.length || m.defaults?.[f.option]"><label :for="f.option+i">Default {{ f.option === 'aspectRatio' ? 'aspect ratio' : f.option }}</label>
                  <select :id="f.option+i" :value="m.defaults?.[f.option] ?? ''" @change="changeDefault(m, f.option, ($event.target as HTMLSelectElement).value)">
                    <option value="">Provider default</option><option v-for="v in m[f.key]" :key="v">{{ v }}</option>
                  </select></div>
              </template>
              <div><label :for="'imAlpha'+i">Supports transparent backgrounds</label><input :id="'imAlpha'+i" v-model="m.transparency" type="checkbox"></div>
              <div v-if="m.transparency || m.defaults?.transparent"><label :for="'imClear'+i">Transparent by default</label>
                <input :id="'imClear'+i" type="checkbox" :checked="m.defaults?.transparent" @change="m.defaults = { ...m.defaults, transparent: ($event.target as HTMLInputElement).checked }"></div>
            </div>
          </details>
          <p v-if="assistants.list.some(a => a.imageModel === m.id)">Used by {{ assistants.list.filter(a => a.imageModel === m.id).map(a => a.name).join(', ') }}</p>
          <div class="page-toolbar">
            <button type="button" class="danger" @click="remove(m)">Remove model</button>
          </div>
        </details>
        <button id="addImageModel" type="button" @click="add">+ Add image model</button>
      </template>
    </fieldset>
  </section>
</template>

<style scoped>
.image-settings { border: 0; min-width: 0; margin: 0; padding: 0; display: grid; gap: .85rem; }
.image-entry { border-top: 1px solid var(--line); padding-block: .8rem; min-width: 0; }
.image-settings summary { cursor: pointer; font-weight: 600; overflow-wrap: anywhere; }
.image-settings details[open] > summary { margin-bottom: .85rem; }
.image-settings p, .image-settings small { color: var(--muted); font-size: var(--fs-small); }
.entry-name { flex: 1; min-width: 0; }
.entry-name small { font-weight: 400; }
.entry-mode { font-weight: 500; font-size: var(--fs-meta); color: var(--muted); }
.image-entry > .page-toolbar { margin: .75rem 0 0; }
.image-settings input[type=checkbox]:not([role=switch]) { width: 1.15rem; justify-self: end; }
.image-settings button { justify-self: start; }
</style>
