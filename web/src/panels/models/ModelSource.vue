<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { ConnectorTestReply, ProviderModel } from '../../../../shared/api.ts';
import type { ImageModel } from '../../../../shared/image_models.ts';
import Popover from '../../ui/Popover.vue';
import { useMenu } from '../../ui/use_menu.ts';
import { api } from '../../core/api.ts';
import type { Draft, ModelDraft } from '../settings/draft.ts';
import { imageEndpoint, suggestedApi } from '../settings/image_draft.ts';

const props = defineProps<{ draft: Draft; model: ImageModel | ModelDraft; index: number | string; locked: boolean }>();
const emit = defineEmits<{ select: [id: string] }>();
const image = computed(() => 'api' in props.model ? props.model : undefined);
const endpoint = computed(() => imageEndpoint(props.draft, props.model.connector));
const { open, root, pop } = useMenu();
const choices = ref<NonNullable<ConnectorTestReply['providerModels']>>([]);
const search = ref<HTMLInputElement>();
const modelInput = ref<HTMLInputElement>();
const trigger = ref<HTMLButtonElement>();
const query = ref('');
const matches = computed(() => {
  const words = query.value.toLowerCase().trim().split(/\s+/);
  return choices.value.filter(m => {
    const text = (m.id + ' ' + (m.name ?? '')).toLowerCase();
    return words.every(word => text.includes(word));
  });
});
function pick(choice?: ProviderModel) {
  if (!choice) return;
  if (image.value && choice.image) Object.assign(image.value, choice.image);
  emit('select', choice.id);
  open.value = false;
  trigger.value?.focus();
}
const busy = ref(false);
const status = ref('');
let request = 0;
watch([() => props.model, () => props.model.connector, endpoint], () => {
  request++;
  choices.value = [];
  open.value = false;
  status.value = '';
  busy.value = false;
});

function connect(id: string) {
  const m = props.model;
  const suggest = 'api' in m && !m.model && m.api === suggestedApi(endpoint.value);
  m.connector = id;
  if (suggest && 'api' in m) m.api = suggestedApi(endpoint.value);
}

async function discover() {
  open.value = !open.value;
  if (!open.value) return;
  query.value = '';
  void nextTick(() => search.value?.focus());
  const { model: m, draft } = props;
  const c = m.connector ? draft.connectors.find(c => c.id.trim() === m.connector) : undefined;
  if (m.connector && !c) { status.value = 'Select an available connection.'; return; }
  if (!endpoint.value) { status.value = 'Enter the API base URL on the connection first.'; return; }
  const token = ++request;
  busy.value = true;
  status.value = 'Checking connection…';
  choices.value = [];
  try {
    const out = await api.post<ConnectorTestReply>('/api/connectors/test', {
      id: c ? c.savedId || c.id : 'default', baseUrl: endpoint.value,
      apiKey: c ? c.apiKey : draft.form.apiKey, useStoredKey: !c || (!!c.savedId && !c.clearKey),
      listModels: image.value ? 'image' : 'chat'
    });
    if (token !== request) return;
    if (!out.ok) { status.value = out.error || 'Connection failed. Check the URL and key.'; return; }
    choices.value = out.providerModels ?? [];
    status.value = choices.value.length ? ''
      : 'Connected. Enter the model ID manually. No matching models were listed.';
  } catch (e) { if (token === request) status.value = e.message; }
  finally { if (token === request) busy.value = false; }
}
</script>

<template>
  <div>
    <label :for="'imConn'+index">Connection</label>
    <div class="connection">
      <select :disabled="locked" :id="'imConn'+index" :value="model.connector ?? ''" @change="connect(($event.target as HTMLSelectElement).value)">
        <option v-if="draft.defaultEndpoint || !model.connector" value="">Default connection</option>
        <option v-if="model.connector && !draft.connectors.some(c => c.id.trim() === model.connector)" :value="model.connector">{{ model.connector }} (missing)</option>
        <option v-for="c in draft.connectors" :key="c.key" :value="c.id.trim()">{{ c.label ? c.id + ' · ' + c.label : c.id }}</option>
      </select>
    </div>
    <small>Requests go to this connection.</small>
  </div>
  <div>
    <label :for="'imModel'+index">Provider model ID</label>
    <div class="connection">
      <input ref="modelInput" :id="'imModel'+index" :value="model.model" :disabled="locked" :required="!!image"
             @input="emit('select', ($event.target as HTMLInputElement).value.trim())" spellcheck="false" autocapitalize="off"
             :aria-describedby="'imHelp'+index" :aria-invalid="!!image && !model.model" :placeholder="image ? 'Exact model ID' : model.id || 'vendor/model-name'">
      <div ref="root" class="provider-picker">
        <button ref="trigger" type="button" class="find-models" :disabled="locked" aria-haspopup="menu" :aria-expanded="open" @click="discover">
          {{ image ? 'Find image models' : 'Find models' }}
        </button>
        <Popover v-if="open" ref="pop" side="left" class="pick-menu provider-menu" aria-label="Choose a provider model">
          <input ref="search" v-model="query" class="pop-search" type="search" placeholder="Search by name or ID"
                 aria-label="Search provider models" @keydown.enter.prevent="pick(matches[0])"
                 @keydown.down.prevent="pop?.el?.querySelector('button')?.focus()">
          <div class="pop-scroll" :aria-busy="busy">
            <button v-for="m in matches" :key="m.id" type="button" class="pop-item provider-option" role="menuitemradio"
                    :aria-checked="model.model === m.id" @click="pick(m)">
              <span>{{ m.id }}</span>
              <small v-if="m.name">{{ m.name }}</small>
            </button>
            <div v-if="!matches.length" class="pop-note" role="status">{{ status || 'No matches. Try another name or ID.' }}</div>
          </div>
          <button type="button" class="pop-item" @click="open = false; modelInput?.focus()">Enter ID manually</button>
        </Popover>
      </div>
    </div>
    <small :id="'imHelp'+index">{{ image ? 'Choosing a model fills in the request format and tools when the provider lists them.' : 'Optional. Leave blank to send the model ID above. Enter a different ID only if the provider requires it.' }}</small>
  </div>
  <div v-if="image">
    <label :for="'imApi'+index">Request format</label>
    <select :disabled="locked" :id="'imApi'+index" v-model="image.api">
      <option value="chat">Chat completions</option>
      <option value="images">Images with multipart edits</option>
      <option value="references">Images with JSON references</option>
    </select>
    <small v-if="image.api === 'chat'">Sends images through /chat/completions with image and text output.</small>
    <small v-else-if="image.api === 'images'">Uses /images/generations and uploads files to /images/edits.</small>
    <small v-else>Sends source images in input_references to /images/generations.</small>
  </div>
</template>

<style scoped>
.connection { display: grid; gap: .5rem; min-width: 0; }
.provider-picker { position: relative; min-width: 0; }
.provider-option { display: block; overflow-wrap: anywhere; white-space: normal; }
.provider-option small { display: block; color: var(--muted); font-size: var(--fs-meta); }
.provider-option[aria-checked=true] { background: var(--accent-soft); }
input[aria-invalid=true] { border-color: var(--err); }
</style>
