<script setup lang="ts">
/** Model defaults: the prompt, sampling, tool turns and caching every model inherits unless it sets its own. */
import { computed } from 'vue';
import { useChat } from '../../stores/chat.ts';
import { useSession } from '../../stores/session.ts';
import { PANEL } from '../../stores/panels.ts';
import { usePanel } from '../usePanel.ts';
import { CACHE_MODES, CACHE_TTLS, REASONING_REPLAY } from './draft.ts';
import { useSettingsDraft } from './draft_store.ts';
import SettingsHead from './SettingsHead.vue';
import SaveBar from './SaveBar.vue';

const store = useSettingsDraft();
const draft = computed(() => store.draft);
const { locked, why } = store;
const chatModels = computed(() => draft.value?.models.filter(m => m.enabled && m.id.trim()) ?? []);
const defaultChat = computed(() => {
  const id = draft.value?.form.model;
  const models = chatModels.value;
  return (models.find(m => m.id === id) ?? models.find(m => m.model && m.model === id) ?? models[0])?.id;
});
// Roles exist only with accounts; there, a role may set its own of these.
const session = useSession();

const { isOpen } = usePanel(PANEL.MODEL_DEFAULTS, {
  onOpen: store.open,
  onClose: ({ swapping }) => { if (!swapping) useChat().focusTick++; },
  canClose: store.canClose
});
</script>

<template>
  <section :id="PANEL.MODEL_DEFAULTS" class="set-panel" :class="{ open: isOpen }" aria-label="Model defaults">
    <SettingsHead title="Model defaults" />
    <div v-if="draft" class="settings-content">
      <section v-if="store.admin && (chatModels.length || draft.imageGeneration.models?.length)" class="set-group">
        <header><h3>Workspace defaults</h3></header>
        <div class="set-grid">
          <div v-if="chatModels.length">
            <label for="defaultChatModel">Default chat model</label>
            <select id="defaultChatModel" :value="defaultChat" :disabled="locked('model')" @change="draft.form.model = ($event.target as HTMLSelectElement).value">
              <option v-for="m in chatModels" :key="m.key" :value="m.id">{{ m.id }}{{ m.label ? ' · ' + m.label : '' }}</option>
            </select>
            <small>New chats start with this model unless a role or person chooses another.</small>
          </div>
          <div v-if="draft.imageGeneration.models?.length">
            <label for="defaultPicture">Default image model</label>
            <select id="defaultPicture" :value="draft.imageGeneration.defaultModel ?? ''" :disabled="locked('imageGeneration')"
                    @change="draft.imageGeneration.defaultModel = ($event.target as HTMLSelectElement).value">
              <option value="">Off</option>
              <option v-for="(m,i) in draft.imageGeneration.models" :key="i" :value="m.id" :disabled="m.enabled === false">
                {{ m.id }}{{ m.label ? ' · ' + m.label : '' }}{{ m.enabled === false ? ' (disabled)' : '' }}
              </option>
            </select>
            <small>Chats use this model for pictures. Assistants inherit it unless they have their own setting. Set output options in Connections &amp; models.</small>
          </div>
        </div>
      </section>
      <section class="set-group">
        <header><h3>Chat responses</h3><p>These settings apply to chat models unless a model overrides them.</p></header>
        <div class="set-grid">
          <div><label for="temperature">Temperature</label><input id="temperature" v-model="draft.form.temperature" type="number" step="0.1" min="0" max="2" placeholder="Provider default" :disabled="locked('temperature')"><small>0 to 2. Blank leaves it to the provider.</small></div>
          <div><label for="maxTokens">Max output tokens</label><input id="maxTokens" v-model="draft.form.maxTokens" type="number" min="1" placeholder="No limit" :disabled="locked('maxTokens')"><small>Per model request. Blank: no limit.</small></div>
          <div><label for="maxToolRounds">Tool round limit</label><input id="maxToolRounds" v-model="draft.form.maxToolRounds" type="number" min="1" max="50" :disabled="locked('maxToolRounds')"><small>Maximum rounds of tool use per reply.</small></div>
        </div>
      </section>
      <section class="set-group">
        <header><h3>Prompt</h3><p>Used unless a model{{ session.personal ? ' or role' : '' }} supplies its own prompt.</p></header>
        <textarea id="systemPrompt" v-model="draft.form.systemPrompt" rows="10" aria-label="System prompt" :disabled="locked('systemPrompt')" :title="why('systemPrompt')" />
      </section>
      <details class="set-group settings-disclosure">
        <summary><h3>Prompt caching</h3></summary>
        <div class="set-grid">
          <div v-if="store.admin"><label for="cache">Prompt caching</label>
            <select id="cache" v-model="draft.form.cache" :disabled="locked('cache')"><option value="true">On</option><option value="false">Off</option></select></div>
          <div><label for="cacheMode">Cache style</label>
            <select id="cacheMode" v-model="draft.form.cacheMode" :disabled="locked('cacheMode')"><option v-for="[v, l] in CACHE_MODES" :key="v" :value="v">{{ l }}</option></select>
            <small>Use Automatic for OpenRouter or local models.</small></div>
          <div><label for="cacheTtl">Prompt cache lifetime</label>
            <select id="cacheTtl" v-model="draft.form.cacheTtl" :disabled="locked('cacheTtl')"><option v-for="[v, l] in CACHE_TTLS" :key="v" :value="v">{{ l }}</option></select>
            <small>For Anthropic models. A one-hour cache costs more to write.</small></div>
        </div>
      </details>
      <details v-if="store.admin" class="set-group settings-disclosure">
        <summary><h3>Advanced request options</h3></summary>
        <div class="set-grid">
          <div><label for="reasoningReplay">Replay past reasoning</label>
            <select id="reasoningReplay" v-model="draft.form.reasoningReplay" :disabled="locked('reasoningReplay')"><option v-for="[v, l] in REASONING_REPLAY" :key="v" :value="v">{{ l }}</option></select></div>
          <div class="span-2"><label for="extraBody">Extra request body (JSON)</label>
            <textarea id="extraBody" v-model="draft.form.extraBody" class="mono" rows="4" spellcheck="false" placeholder="{}" :disabled="locked('extraBody')" />
            <small>Merged into every completion request, e.g. gateway routing.</small></div>
        </div>
      </details>
    </div>
    <SaveBar />
  </section>
</template>
