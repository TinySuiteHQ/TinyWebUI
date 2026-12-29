<script setup lang="ts">
import { computed } from 'vue';
import type { ModelChoice } from '../../../../shared/api.ts';
import type { AssistantModelSettings } from '../../../../shared/assistant.ts';
import { THINKING_CHOICES } from '../../../../shared/settings.ts';
import { levelName } from '../composer/levels.ts';
import { MODEL_NUMBER_FIELDS, MODEL_SELECT_FIELDS } from '../composer/model_options.ts';

const props = defineProps<{ catalog: ModelChoice[] }>();
const model = defineModel<string>('model', { required: true });
const settings = defineModel<AssistantModelSettings>('settings', { required: true });
const selected = computed(() => props.catalog.find(m => m.id === model.value));
const count = computed(() => Object.keys(settings.value).length);
// An unpinned assistant may run on different models. Only offer levels at
// least one of them understands. The active model still checks each request.
const levels = computed(() => THINKING_CHOICES.filter(level =>
  (model.value ? [selected.value] : props.catalog).some(m => m?.thinking?.choices.includes(level))));
const unsupported = computed(() => settings.value.thinking && !levels.value.includes(settings.value.thinking));

function change(key: keyof AssistantModelSettings, event: Event) {
  const field = event.target;
  if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement)) return;
  const next = { ...settings.value };
  if (!field.value) delete next[key];
  else if (field instanceof HTMLInputElement && !field.validity.badInput) Object.assign(next, { [key]: field.valueAsNumber });
  else if (field instanceof HTMLSelectElement) Object.assign(next, { [key]: field.value });
  settings.value = next;
}
</script>

<template>
  <details class="assistant-section assistant-model">
    <summary>Model <span class="meta">{{ selected?.name || model || 'Default' }}<template v-if="count"> · {{ count }} custom</template></span></summary>
    <div v-if="catalog.length || model" class="field">
      <label class="field-label" for="assistantModel">Model</label>
      <select id="assistantModel" v-model="model">
        <option value="">Workspace or composer choice</option>
        <option v-for="m in catalog" :key="m.id" :value="m.id">{{ m.name || m.id }}</option>
        <option v-if="model && !selected" :value="model">{{ model }} (unavailable)</option>
      </select>
    </div>
    <p class="field-hint">Changes follow this assistant across models. Leave fields blank to inherit defaults. Role settings take priority.</p>
    <div v-if="levels.length || settings.thinking" class="field">
      <label class="field-label" for="assistantThinking">Reasoning effort</label>
      <select id="assistantThinking" :value="settings.thinking ?? ''" @change="change('thinking', $event)">
        <option value="">Inherit</option>
        <option v-for="level in levels" :key="level" :value="level">{{ level === 'provider' ? 'Provider default' : levelName(level) }}</option>
        <option v-if="unsupported && settings.thinking" :value="settings.thinking">{{ levelName(settings.thinking) }} (unavailable)</option>
      </select>
      <small v-if="unsupported || !model" class="field-hint">Models that don’t offer this level use their own default.</small>
    </div>
    <div v-for="n in MODEL_NUMBER_FIELDS" :key="n.key" class="field">
      <label class="field-label" :for="'assistant-' + n.key">{{ n.label }}</label>
      <input :id="'assistant-' + n.key" type="number" :value="settings[n.key]" v-bind="n.attrs"
             placeholder="Inherit" @input="change(n.key, $event)">
      <small class="field-hint">{{ n.note }}</small>
    </div>
    <details>
      <summary>Caching and reasoning history</summary>
      <div v-for="item in MODEL_SELECT_FIELDS" :key="item.key" class="field">
        <label class="field-label" :for="'assistant-' + item.key">{{ item.label }}</label>
        <select :id="'assistant-' + item.key" :value="settings[item.key] ?? ''" @change="change(item.key, $event)">
          <option value="">Inherit</option>
          <option v-for="[value, label] in item.options" :key="value" :value="value">{{ label }}</option>
        </select>
      </div>
    </details>
    <button v-if="count" type="button" class="link" @click="settings = {}">Reset overrides</button>
  </details>
</template>
