<script setup lang="ts">
import type { ModelDraft } from '../settings/draft.ts';
import Icon from '../../ui/Icon.vue';

defineProps<{ model: ModelDraft, isDefault: boolean }>();
const emit = defineEmits<{ open: [] }>();
</script>

<template>
  <button type="button" class="model-link" :class="{ off: !model.enabled }" @click="emit('open')">
    <span class="model-text">
      <span class="model-name">{{ model.id || 'Untitled model' }}</span>
      <span class="model-sub">{{ [model.label, model.model !== model.id ? model.model : '', model.enabled ? '' : 'disabled'].filter(Boolean).join(' · ') }}</span>
    </span>
    <!-- Only what is switched off: on is the default and says nothing. -->
    <span class="model-chips">
      <span v-if="isDefault" class="chip chip-default">default</span>
      <span v-if="!model.images" class="chip">no images</span>
      <span v-if="!model.tools" class="chip">no tools</span>
    </span>
    <Icon class="chev" name="chevronRight" size="1rem" />
  </button>
</template>
