<script setup lang="ts">
import { computed } from 'vue';
import { imageCatalog, type ImageModel } from '../../../../shared/image_models.ts';
import type { ConnectorDraft, Draft, ModelDraft } from '../settings/draft.ts';
import ModelLink from './ModelLink.vue';

const props = defineProps<{ draft: Draft; catalogLocked: boolean; modelLocked: boolean; imagesVisible: boolean; imagesLocked: boolean }>();
const emit = defineEmits<{
  endpoint: []; connector: [c: ConnectorDraft]; model: [m: ModelDraft]; addModel: [connectorId: string]; addConnector: [];
  image: [m: ImageModel]; addImage: [connectorId: string]; convert: [];
}>();
const catalog = computed(() => imageCatalog(props.draft.imageGeneration));
const legacy = computed(() => !props.draft.imageGeneration.models && !!props.draft.imageGeneration.model);
const host = (url: string) => { try { return new URL(url).host || url; } catch { return url || 'no URL set'; } };

const groups = computed(() => {
  const d = props.draft;
  const images = props.imagesVisible ? catalog.value.models : [];
  const group = (id: string, connection?: ConnectorDraft, missing = false) => ({
    id, connection, missing,
    chats: d.models.filter(m => (m.connector || '') === id),
    images: images.filter(m => (m.connector || '') === id)
  });
  const result = d.connectors.map(c => group(c.id.trim(), c));
  if (d.defaultEndpoint || images.some(m => !m.connector)) result.unshift(group(''));
  // Keep models editable while their connection has been removed from the draft.
  for (const m of [...d.models, ...images]) {
    if (m.connector && !result.some(g => g.id === m.connector)) result.push(group(m.connector, undefined, true));
  }
  return result;
});
</script>

<template>
  <div>
    <section v-for="g in groups" :key="g.connection?.key ?? g.id" class="set-group ep-card">
      <div class="ep-head">
        <div v-if="g.missing"><h3>{{ g.id }}</h3><p>Connection removed. Reassign or remove its models before saving.</p></div>
        <div v-else-if="g.connection">
          <h3>{{ g.id || 'New connection' }}</h3>
          <p>{{ g.connection.label ? g.connection.label + ' · ' : '' }}{{ host(g.connection.baseUrl) }} · {{ g.connection.apiKey || (g.connection.hasApiKey && !g.connection.clearKey) ? 'key set' : 'no key' }}</p>
        </div>
        <div v-else><h3>Default connection</h3><p>{{ host(draft.form.baseUrl) }} · {{ draft.defaultKey.set ? 'key …' + draft.defaultKey.hint : 'no key' }}</p></div>
        <button v-if="!g.missing" type="button" @click="g.connection ? emit('connector', g.connection) : emit('endpoint')">Edit</button>
      </div>
      <template v-if="!g.connection || g.id">
        <div v-if="!g.missing || g.chats.length" class="model-kind">
          <h4>Chat models</h4>
          <div v-if="g.chats.length" class="model-list">
            <ModelLink v-for="m in g.chats" :key="m.key" :model="m" :is-default="!!m.id && m.id === draft.form.model" @open="emit('model', m)" />
          </div>
          <div v-else-if="!g.id && !draft.models.length" class="ep-open">
            <label for="model">Default chat model ID</label>
            <input id="model" v-model="draft.form.model" spellcheck="false" :disabled="modelLocked">
            <small>Any chat model ID works until you add a list of models to choose from.</small>
          </div>
          <button v-if="!catalogLocked && !g.missing" type="button" class="add-model" @click="emit('addModel', g.id)">+ Add chat model</button>
        </div>
        <div v-if="imagesVisible && (g.images.length || (!imagesLocked && !g.missing && !legacy))" class="model-kind">
          <h4>Image models</h4>
          <template v-if="legacy">
            <p class="ep-empty">{{ draft.imageGeneration.model }} · Generate only</p>
            <button type="button" :disabled="imagesLocked" @click="emit('convert')">Convert to catalog</button>
            <small>Convert the single model to add more models or enable editing. Save to apply.</small>
          </template>
          <template v-else>
            <div v-if="g.images.length" class="model-list">
              <ModelLink v-for="(m,i) in g.images" :key="i" :model="m" :is-default="!!m.id && m.id === catalog.defaultModel" @open="emit('image', m)" />
            </div>
            <button v-if="!imagesLocked && !g.missing" type="button" class="add-model add-image-model" @click="emit('addImage', g.id)">+ Add image model</button>
          </template>
        </div>
      </template>
    </section>
    <section v-if="!groups.length" class="set-group ep-card ep-setup">
      <h3>Connect a model API</h3>
      <p>Add a provider connection, then choose its chat and image models.</p>
      <button v-if="!catalogLocked" type="button" class="primary" @click="emit('addConnector')">Add a connection</button>
    </section>
    <div v-else-if="!catalogLocked" class="set-add"><button type="button" @click="emit('addConnector')">+ Add connection</button></div>
  </div>
</template>

<style scoped>
.model-kind { border-top: 1px solid var(--line); margin-top: 1rem; padding-top: .875rem; }
.model-kind h4 { font-size: var(--fs-small); margin: 0 0 .375rem; font-weight: 600; }
.ep-head h3 { overflow-wrap: anywhere; }
</style>
