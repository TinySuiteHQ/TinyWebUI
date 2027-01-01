<script setup lang="ts">
import type { ImageModel } from '../../../../shared/image_models.ts';
import type { ModelDraft } from '../settings/draft.ts';
import Icon from '../../ui/Icon.vue';

defineProps<{ model: ModelDraft | ImageModel, isDefault: boolean }>();
const emit = defineEmits<{ open: [] }>();
</script>

<template>
  <button type="button" class="model-link" :class="{ off: model.enabled === false }" @click="emit('open')">
    <span class="model-text">
      <span class="model-name">{{ model.id || 'Untitled model' }}</span>
      <span class="model-sub">{{ [model.label, model.model !== model.id ? model.model : '', model.enabled === false ? 'disabled' : ''].filter(Boolean).join(' · ') }}</span>
    </span>
    <span class="model-chips">
      <span v-if="isDefault" class="chip chip-default">default</span>
      <span v-if="'api' in model" class="chip">{{ model.generate === false ? 'edit' : model.maxReferences ? 'generate & edit' : 'generate' }}</span>
      <template v-else>
        <span v-if="!model.images" class="chip">no image input</span>
        <span v-if="!model.tools" class="chip">no tools</span>
      </template>
    </span>
    <Icon class="chev" name="chevronRight" size="1rem" />
  </button>
</template>

<style scoped>
.model-name { overflow-wrap: anywhere; }
.model-chips { max-width: 46%; }
.chip { text-align: center; }
</style>
