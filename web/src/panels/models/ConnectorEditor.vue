<script setup lang="ts">
import type { ConnectorTestReply } from '../../../../shared/api.ts';
/** One connector: an OpenAI-compatible API, its URL and a key if it needs one. Its models are added under it. */
import { ref, useId } from 'vue';
import ConfirmButton from '../../ui/ConfirmButton.vue';
import Icon from '../../ui/Icon.vue';
import { api } from '../../core/api.ts';
import type { ConnectorDraft, Draft } from '../settings/draft.ts';

const props = defineProps<{ draft: Draft, connector: ConnectorDraft, locked: boolean, allowImages: boolean }>();
const emit = defineEmits<{ remove: [], addImage: [connectorId: string], addModel: [connectorId: string] }>();
const uid = useId();
const fid = (key: string) => `${uid}-${key}`;
const msg = ref('');
const idEl = ref<HTMLInputElement>();
let lastId = props.connector.id;
function renamed() {
  const next = props.connector.id.trim();
  if (!next) return;
  if (lastId) {
    for (const m of [...props.draft.models, ...(props.draft.imageGeneration.models ?? [])]) {
      if (m.connector === lastId) m.connector = next;
    }
  }
  lastId = next;
}

const urlEl = ref<HTMLInputElement>();
function ready() {
  const c = props.connector;
  if (!c.id.trim()) { msg.value = 'Enter a connection ID first.'; idEl.value?.focus(); return false; }
  try {
    if (/^https?:$/.test(new URL(c.baseUrl).protocol)) return true;
  } catch { /* The same help covers an empty or malformed address. */ }
  msg.value = 'Enter a valid API URL including http:// or https://.';
  urlEl.value?.focus();
  return false;
}

async function test() {
  if (!ready()) return;
  msg.value = 'Checking connection…';
  try {
    const out = await api.post<ConnectorTestReply>('/api/connectors/test', { id: props.connector.savedId || props.connector.id.trim(), baseUrl: props.connector.baseUrl.trim(), apiKey: props.connector.apiKey,
      useStoredKey: !!props.connector.savedId && !props.connector.clearKey });
    msg.value = out.ok ? `reachable${out.models != null ? ` · ${out.models} models` : ''}` : out.error || `status ${out.status}`;
  } catch (err) { msg.value = err.message; }
}

// The second step of setting one up: the models people pick from it.
function addModel() {
  const id = props.connector.id.trim();
  if (!ready()) return;
  emit('addModel', id);
}
</script>

<template>
  <div>
    <section class="set-group">
      <header><h3>Provider connection</h3><p>Enter the API address once, then add the models you want to use.</p></header>
      <div class="set-grid">
        <div>
          <label :for="fid('id')">Connection ID</label>
          <input :id="fid('id')" ref="idEl" v-model.trim="connector.id" required placeholder="openrouter" spellcheck="false"
                 :readonly="Boolean(connector.savedId)" :disabled="locked" @change="renamed">
          <small>Required. Models use this ID to find the provider. It is fixed after saving.</small>
        </div>
        <div>
          <label :for="fid('label')">Display name</label>
          <input :id="fid('label')" v-model="connector.label" :placeholder="connector.id || 'Optional'" :disabled="locked">
          <small>Optional. Show this name alongside the connection ID when choosing a provider.</small>
        </div>
        <div>
          <label :for="fid('url')">API base URL</label>
          <input :id="fid('url')" ref="urlEl" type="url" required v-model.trim="connector.baseUrl"
                 @input="msg = ''"
                 placeholder="https://api.example.com/v1" spellcheck="false" :disabled="locked">
          <small>Use the address before /chat/completions, usually ending in /v1.</small>
        </div>
        <div>
          <label :for="fid('key')">API key</label>
          <!-- new-password, not off: browsers ignore off on password fields and fill in the saved login. -->
          <input :id="fid('key')" v-model="connector.apiKey" type="password" autocomplete="new-password" spellcheck="false" :disabled="locked || connector.clearKey"
                 :placeholder="connector.hasApiKey ? `set (…${connector.keyHint}), blank keeps it` : 'optional'">
          <small>{{ connector.hasApiKey ? 'Leave blank to keep the saved key.' : 'Paste the provider’s key if it requires one.' }}</small>
        </div>
        <div v-if="connector.hasApiKey">
          <label :for="fid('clear')">Remove the stored key</label>
          <span class="set-switch">
            <input :id="fid('clear')" v-model="connector.clearKey" type="checkbox" role="switch" :disabled="locked">
            <span class="switch-track" />
          </span>
          <small>On save, it is deleted from the secrets file.</small>
        </div>
        <div>
          <label :for="fid('test')">Connection test</label>
          <span class="set-inline-btn set-test">
            <button :id="fid('test')" type="button" :disabled="locked" @click="test">Test connection</button>
            <span class="head-status" role="status">{{ msg }}</span>
          </span>
          <small>Requests the model list without sending a chat message.</small>
        </div>
      </div>
    </section>
    <div class="set-foot cfg-actions">
      <ConfirmButton class="danger" label="Remove connection" verb="remove" :disabled="locked" @confirm="emit('remove')" />
      <button v-if="allowImages" type="button" :disabled="locked" @click="ready() && emit('addImage', connector.id.trim())">Add image model</button>
      <button type="button" class="primary with-icon" :disabled="locked" @click="addModel">Add chat model<Icon name="arrowRight" /></button>
    </div>
  </div>
</template>
