<script setup lang="ts">
import { computed } from 'vue';
import { IMAGE_OPTIONS, MAX_REFERENCES, type ImageOptionKey, type ImageModel } from '../../../../shared/image_models.ts';
import ConfirmButton from '../../ui/ConfirmButton.vue';
import ModelSource from './ModelSource.vue';
import { useAssistant } from '../../stores/assistant.ts';
import type { Draft } from '../settings/draft.ts';

const props = defineProps<{ draft: Draft; model: ImageModel; locked: boolean }>();
const emit = defineEmits<{ remove: [] }>();
const assistants = useAssistant();
const m = computed(() => props.model);
const i = computed(() => props.draft.imageGeneration.models?.indexOf(props.model) ?? -1);
const usedBy = computed(() => assistants.list.filter(a => a.imageModel === m.value.id).map(a => a.name));
let editingDefault: ImageModel | undefined;
const modes = { generate: 'Generate only', both: 'Generate and edit', edit: 'Edit only' };
function mode(m: ImageModel) {
  return m.generate === false ? 'edit' : m.maxReferences ? 'both' : 'generate';
}
function setMode(m: ImageModel, value: string) {
  m.generate = value !== 'edit';
  m.maxReferences = value === 'generate' ? 0 : m.maxReferences || 1;
}
const fields = (m: ImageModel) => IMAGE_OPTIONS.filter(f => m.api !== 'images' || m[f.key]?.length ||
  (f.key !== 'aspectRatios' && f.key !== 'resolutions'));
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
function setTransparency(model: ImageModel, supported: boolean) {
  model.transparency = supported;
  if (!supported && model.defaults) delete model.defaults.transparent;
}
function setValues(m: ImageModel, field: typeof IMAGE_OPTIONS[number], raw: string) {
  const values = [...new Set(raw.split(',').map(v => v.trim()).filter(Boolean))];
  m[field.key] = values;
  if (!values.includes(m.defaults?.[field.option] ?? '')) changeDefault(m, field.option, '');
}
</script>

<template>
  <div>
    <fieldset class="image-settings" :disabled="locked">
      <section class="set-group">
        <header><h3>Image model</h3><p>Chats and assistants can use this model to create or edit pictures.</p></header>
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
            </select><small>Choose what this model supports. Manage approval for all image tools in Chat behaviour.</small></div>
          <div v-if="mode(m) !== 'generate'"><label :for="'imRefs'+i">Maximum source images</label>
            <select :id="'imRefs'+i" v-model.number="m.maxReferences">
              <option v-for="n in MAX_REFERENCES" :key="n" :value="n">{{ n }}</option>
            </select><small>How many images the provider accepts in one edit.</small></div>
          <div><label :for="'imEnabled'+i">Enabled</label>
            <span class="set-switch"><input :id="'imEnabled'+i" type="checkbox" role="switch" :checked="m.enabled !== false" @change="m.enabled = ($event.target as HTMLInputElement).checked"><span class="switch-track" /></span>
            <small>Turn off to keep these settings without offering the model.</small></div>
        </div>
        <small v-if="usedBy.length">Selected by {{ usedBy.join(', ') }}</small>
        <small v-if="draft.imageGeneration.defaultModel === m.id && m.id">Workspace default. Change it in Model defaults.</small>
      </section>
      <details class="set-group settings-disclosure image-output">
        <summary><h3>Supported image options</h3></summary>
        <p>List only values this provider accepts, separated by commas. Leave blank to use the provider’s settings.</p>
        <div class="set-grid">
          <div v-for="f in fields(m)" :key="f.key"><label :for="f.key+i">{{ f.label }}</label>
            <input :id="f.key+i" :value="m[f.key]?.join(', ')" @change="setValues(m, f, ($event.target as HTMLInputElement).value)">
            <small>{{ f.hint }}</small>
          </div>
          <div><label :for="'imAlpha'+i">Supports transparent backgrounds</label>
            <span class="set-switch"><input :id="'imAlpha'+i" :checked="m.transparency" type="checkbox" role="switch"
              @change="setTransparency(m, ($event.target as HTMLInputElement).checked)"><span class="switch-track" /></span>
          </div>
        </div>
      </details>
      <section class="set-group">
        <header><h3>Image output defaults</h3><p>Apply only to this image model when a request leaves an option out.</p></header>
        <div v-if="fields(m).some(f => m[f.key]?.length) || m.transparency" class="set-grid">
          <template v-for="f in fields(m)" :key="f.key">
            <div v-if="m[f.key]?.length"><label :for="f.option+i">Default {{ f.option === 'aspectRatio' ? 'aspect ratio' : f.option }}</label>
              <select :id="f.option+i" :value="m.defaults?.[f.option] ?? ''" @change="changeDefault(m, f.option, ($event.target as HTMLSelectElement).value)">
                <option value="">Provider default</option><option v-for="v in m[f.key]" :key="v">{{ v }}</option>
              </select>
            </div>
          </template>
          <div v-if="m.transparency"><label :for="'imClear'+i">Transparent by default</label>
            <span class="set-switch"><input :id="'imClear'+i" type="checkbox" role="switch" :checked="m.defaults?.transparent"
              @change="m.defaults = { ...m.defaults, transparent: ($event.target as HTMLInputElement).checked }"><span class="switch-track" /></span>
          </div>
        </div>
        <small v-else>The provider chooses the output settings. Add supported options above to set your own defaults.</small>
      </section>
      <div class="set-foot"><ConfirmButton class="danger" label="Remove image model" verb="remove" @confirm="emit('remove')" /></div>
    </fieldset>
  </div>
</template>

<style scoped>
.image-settings { border: 0; min-width: 0; margin: 0; padding: 0; }
</style>
