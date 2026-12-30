<script setup lang="ts">
import { computed, ref } from 'vue';
import { IMAGE_APIS, IMAGE_APPROVALS, IMAGE_OPTIONS, MAX_REFERENCES, type ImageOptionKey, imageCatalog, type ImageModel } from '../../../../shared/image_models.ts';
import { api } from '../../core/api.ts';
import type { ConnectorTestReply } from '../../../../shared/api.ts';
import { useAssistant } from '../../stores/assistant.ts';
import type { Draft } from '../settings/draft.ts';

const props = defineProps<{ draft: Draft; locked: boolean }>();
const assistants = useAssistant();
const catalog = computed(() => imageCatalog(props.draft.imageGeneration));
const active = ref(-1);
const testResult = ref('');
const apiLabels: Record<typeof IMAGE_APIS[number],string> = {
  images: 'Images · multipart edits', references: 'Images · JSON references', chat: 'Chat completions'
};
const approvals: Record<typeof IMAGE_APPROVALS[number],string> = {
  all: 'Every request', edits: 'Edits only', auto: 'Allow automatically'
};
const fields = (m: ImageModel) => IMAGE_OPTIONS.filter(f => m.api !== 'images' || m[f.key]?.length ||
  (f.key !== 'aspectRatios' && f.key !== 'resolutions'));
function add() {
  const cat = catalog.value;
  let id = 'image';
  for (let i=2; cat.models.some(m => m.id === id); i++) id = 'image-' + i;
  const entry: ImageModel = { id, model: '', connector: props.draft.defaultEndpoint ? '' : props.draft.connectors[0]?.id ?? '',
    api: 'images', enabled: true, generate: true, maxReferences: 0 };
  props.draft.imageGeneration = { ...cat, models: [...cat.models,entry], defaultModel: cat.models.length ? cat.defaultModel : id };
  active.value = cat.models.length;
}
function remove(m: ImageModel) {
  const cat = catalog.value;
  props.draft.imageGeneration = { ...cat, defaultModel: cat.defaultModel === m.id ? '' : cat.defaultModel, models: cat.models.filter(x => x !== m) };
  active.value = -1;
}
function rename(m: ImageModel, id: string) {
  if (props.draft.imageGeneration.defaultModel === m.id) props.draft.imageGeneration.defaultModel = id;
  m.id = id;
}
function changeDefault(m: ImageModel, key: ImageOptionKey, value: string) {
  if (value) (m.defaults ??= {})[key] = value;
  else if (m.defaults) delete m.defaults[key];
}
async function test(m: ImageModel) {
  testResult.value = 'Checking connection…';
  const c = m.connector ? props.draft.connectors.find(c => c.id === m.connector) : undefined;
  if (m.connector && !c) { testResult.value = 'Select an available connection.'; return; }
  if (c && !c.savedId && !c.apiKey) { testResult.value = 'Save this connection before testing it.'; return; }
  try {
    const out = await api.post<ConnectorTestReply>('/api/connectors/test', {
      id: c ? c.savedId || c.id : 'default', baseUrl: c ? c.baseUrl : props.draft.form.baseUrl,
      apiKey: c ? c.apiKey : props.draft.form.apiKey
    });
    testResult.value = out.ok ? 'Connection reachable. No image requested.' : out.error || 'Connection failed';
  } catch (e) { testResult.value = e.message; }
}
</script>

<template>
  <section class="set-group">
    <header><h3>Image models</h3><p>Chat models can call these tools to create or edit pictures.</p></header>
    <fieldset class="image-settings" :disabled="locked">
      <template v-if="!draft.imageGeneration.models && catalog.models.length">
        <p>{{ draft.imageGeneration.model }} · Generation only</p>
        <button type="button" @click="draft.imageGeneration = { ...catalog, approval: 'edits' }">Convert to catalog</button>
        <small>Save to replace the single model configuration. Editing stays off until you allow sources.</small>
      </template>
      <template v-else>
        <div v-if="catalog.models.length" class="set-grid">
          <div><label for="defaultPicture">Default image model</label>
            <select id="defaultPicture" v-model="draft.imageGeneration.defaultModel">
              <option value="">Off</option>
              <option v-for="m in catalog.models" :key="m.id" :value="m.id">{{ m.label || m.id }}{{ m.enabled === false ? ' (disabled)' : '' }}</option>
            </select><small>Used in chats and inherited by assistants.</small></div>
          <div><label for="imageApproval">Ask for approval</label>
            <select id="imageApproval" :value="catalog.approval" @change="draft.imageGeneration.approval = IMAGE_APPROVALS.find(v => v === ($event.target as HTMLSelectElement).value)">
              <option v-for="v in IMAGE_APPROVALS" :key="v" :value="v">{{ approvals[v] }}</option>
            </select><small>Edits send selected pictures to the image provider. Calls may cost money.</small></div>
        </div>
        <details v-for="(m,i) in catalog.models" :key="i" :open="active === i" class="image-entry"
                 @toggle="if (($event.target as HTMLDetailsElement).open) { active = i; testResult = '' }">
          <summary>{{ m.label || m.id || 'New image model' }} · {{ m.enabled === false ? 'Disabled' : m.maxReferences ? (m.generate === false ? 'Editing' : 'Generation and editing') : 'Generation' }}</summary>
          <div class="set-grid">
            <div><label :for="'imLabel'+i">Display name</label><input :id="'imLabel'+i" v-model="m.label"></div>
            <div><label :for="'imId'+i">Catalog ID</label><input :id="'imId'+i" :value="m.id" @input="rename(m,($event.target as HTMLInputElement).value.trim())">
              <small>Keep this stable. Assistants use it to select this model.</small></div>
            <div><label :for="'imConn'+i">Connection</label>
              <select :id="'imConn'+i" :value="m.connector ?? ''" @change="m.connector = ($event.target as HTMLSelectElement).value">
                <option value="">Default connection</option>
                <option v-for="c in draft.connectors" :key="c.key" :value="c.id">{{ c.label || c.id }}</option>
              </select></div>
            <div><label :for="'imModel'+i">Provider model ID</label><input :id="'imModel'+i" v-model.trim="m.model" spellcheck="false"></div>
            <div><label :for="'imApi'+i">Request format</label>
              <select :id="'imApi'+i" v-model="m.api"><option v-for="v in IMAGE_APIS" :key="v" :value="v">{{ apiLabels[v] }}</option></select></div>
            <div><label :for="'imEnabled'+i">Enabled</label><input :id="'imEnabled'+i" type="checkbox" :checked="m.enabled !== false" @change="m.enabled = ($event.target as HTMLInputElement).checked"></div>
            <div><label :for="'imCreate'+i">Generate from text</label><input :id="'imCreate'+i" type="checkbox" :checked="m.generate !== false" @change="m.generate = ($event.target as HTMLInputElement).checked"></div>
            <div><label :for="'imRefs'+i">Maximum source images</label><input :id="'imRefs'+i" type="number" min="0" :max="MAX_REFERENCES" :value="m.maxReferences ?? 0" @input="m.maxReferences = Number(($event.target as HTMLInputElement).value)">
              <small>Zero disables edits. Allow up to {{ MAX_REFERENCES }} sources.</small></div>
          </div>
          <details>
            <summary>Output options</summary>
            <p>List supported values separated by commas. Leave blank for provider defaults.</p>
            <div class="set-grid">
              <template v-for="f in fields(m)" :key="f.key">
                <div><label :for="f.key+i">{{ f.label }}</label>
                  <input :id="f.key+i" :value="m[f.key]?.join(', ')" @change="m[f.key] = ($event.target as HTMLInputElement).value.split(',').map(v => v.trim()).filter(Boolean)">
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
            <button type="button" @click="test(m)">Test connection</button>
            <button type="button" class="danger" @click="remove(m)">Remove model</button>
          </div>
          <small v-if="active === i" role="status">{{ testResult }}</small>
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
.image-settings input[type=checkbox] { width: 1.15rem; justify-self: end; }
.image-settings button { justify-self: start; }
</style>
