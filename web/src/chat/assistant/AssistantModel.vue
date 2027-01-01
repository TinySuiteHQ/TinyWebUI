<script setup lang="ts">
import { computed } from 'vue';
import { useSession } from '../../stores/session.ts';
import type { AssistantModelView } from '../../../../shared/api.ts';
import type { AssistantModelSettings } from '../../../../shared/assistant.ts';
import { THINKING_CHOICES } from '../../../../shared/settings.ts';
import { levelName } from '../composer/levels.ts';
import { MODEL_NUMBER_FIELDS, MODEL_SELECT_FIELDS } from '../composer/model_options.ts';

const props = defineProps<{ catalog: AssistantModelView[], inherited?: AssistantModelView | null, workspace?: boolean }>();
const session = useSession();
const prefix = computed(() => props.workspace ? 'defaultAssistant' : 'assistant');
const model = defineModel<string>('model', { required: true });
const settings = defineModel<AssistantModelSettings>('settings', { required: true });
const selected = computed(() => props.catalog.find(m => m.id === model.value));
const count = computed(() => Object.keys(settings.value).length);
const active = computed(() => model.value ? selected.value : props.inherited);
const levels = computed(() => active.value?.thinking?.choices ?? (props.workspace && !model.value
  ? THINKING_CHOICES.filter(level => props.catalog.some(m => m.thinking?.choices.includes(level))) : []));
const effort = computed(() => {
  const view = active.value;
  if (!view?.thinking) return '';
  const pick = session.thinkingPick;
  const level = view.values.thinking ?? (!props.workspace && view.thinking.choices.find(v => v === pick) || view.thinking.default);
  return level === 'provider' ? 'Provider default' : levelName(level);
});
function inherit(value: string | number | undefined) {
  return value == null || value === '' ? 'Inherit' : `Inherit (${value})`;
}
function numeric(key: typeof MODEL_NUMBER_FIELDS[number]['key']) {
  return active.value?.values[key] ?? (active.value ? (key === 'maxTokens' ? 'No limit' : 'Provider default') : undefined);
}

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
    <summary>Chat model <span class="meta">{{ model ? selected?.name || model : inherit(inherited?.name ?? undefined) }}<template v-if="count"> · {{ count }} custom</template></span></summary>
    <div v-if="!workspace && (catalog.length || model)" class="field">
      <label class="field-label" for="assistantModel">Chat model</label>
      <select id="assistantModel" v-model="model">
        <option value="">{{ inherit(inherited?.name ?? undefined) }}</option>
        <option v-for="m in catalog" :key="m.id" :value="m.id">{{ m.name || m.id }}</option>
        <option v-if="model && !selected" :value="model">{{ model }} (unavailable)</option>
      </select>
    </div>
    <p class="field-hint">{{ workspace ? 'Applies to assistants unless they override a field. Blank fields follow the model.' : 'Blank fields follow the workspace and model. Your changes stay with this assistant.' }} Role settings take priority.</p>
    <div v-if="levels.length || settings.thinking" class="field">
      <label class="field-label" :for="prefix + 'Thinking'">Reasoning effort</label>
      <select :id="prefix + 'Thinking'" :value="settings.thinking ?? ''" @change="change('thinking', $event)">
        <option value="">{{ inherit(effort) }}</option>
        <option v-for="level in levels" :key="level" :value="level">{{ level === 'provider' ? 'Provider default' : levelName(level) }}</option>
        <option v-if="unsupported && settings.thinking" :value="settings.thinking">{{ levelName(settings.thinking) }} (unavailable)</option>
      </select>
      <small v-if="unsupported || !model" class="field-hint">Models that don’t offer this level use their own default.</small>
    </div>
    <div v-for="n in MODEL_NUMBER_FIELDS" :key="n.key" class="field">
      <label class="field-label" :for="prefix + '-' + n.key">{{ n.label }}</label>
      <input :id="prefix + '-' + n.key" type="number" :value="settings[n.key]" v-bind="n.attrs"
             :placeholder="inherit(numeric(n.key))" @input="change(n.key, $event)">
      <small v-if="active?.enforced.includes(n.key)" class="field-hint">Your role sets this to {{ numeric(n.key) }}. It takes precedence over any saved value.</small>
      <small v-else class="field-hint">{{ n.note }}</small>
    </div>
    <details>
      <summary>Caching and reasoning history</summary>
      <div v-for="item in MODEL_SELECT_FIELDS" :key="item.key" class="field">
        <label class="field-label" :for="prefix + '-' + item.key">{{ item.label }}</label>
        <select :id="prefix + '-' + item.key" :value="settings[item.key] ?? ''" @change="change(item.key, $event)">
          <option value="">{{ inherit(item.options.find(([v]) => v === active?.values[item.key])?.[1]) }}</option>
          <option v-for="[value, label] in item.options" :key="value" :value="value">{{ label }}</option>
        </select>
      </div>
    </details>
    <button v-if="count" type="button" class="link" @click="settings = {}">Reset overrides</button>
  </details>
</template>
