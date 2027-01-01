<script setup lang="ts">
import type { ImageChoice } from '../../../../shared/image_models.ts';
import { computed } from 'vue';

const props = defineProps<{ id: string; choices: ImageChoice[]; inherited?: string | null; workspace?: boolean }>();
const model = defineModel<string | null>();
const label = computed(() => !props.inherited ? 'Off' : props.choices.find(m => m.id === props.inherited)?.label ?? 'Unavailable');
</script>

<template>
  <div v-if="choices.length || model !== undefined || inherited" class="field">
    <label class="field-label" :for="id">Image model</label>
    <select :id="id" v-model="model">
      <option :value="undefined">Inherit ({{ label }})</option>
      <option :value="null">Off</option>
      <option v-if="model && !choices.some(m => m.id === model)" :value="model">{{ model }} (unavailable)</option>
      <option v-for="m in choices" :key="m.id" :value="m.id">{{ m.label }}</option>
    </select>
    <small class="field-hint">{{ workspace ? 'Assistants inherit the image model in Model defaults unless you choose another here.' : 'Inherit the assistant default, choose a model, or turn pictures off for this assistant.' }} Image tools must also be allowed.</small>
  </div>
</template>
