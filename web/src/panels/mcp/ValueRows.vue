<script setup lang="ts">
/** Names and values (environment variables, headers), a row each. A stored credential shows as dots until something is typed over it. */
import Icon from '../../ui/Icon.vue';
import { looksSecret, newValue, type ValueRow } from './server_form.ts';

defineProps<{ label: string, noun: string, namePlaceholder: string, valuePlaceholder: string }>();
const rows = defineModel<ValueRow[]>({ required: true });
</script>

<template>
  <div class="field" role="group" :aria-label="label">
    <span class="field-label">{{ label }}</span>
    <div v-for="(row, i) in rows" :key="row.id" class="value-row named">
      <!-- Renaming a stored value would need the value, which this page was never given. -->
      <input v-model="row.name" :readonly="row.kept" :aria-label="`${noun} ${i + 1} name`" :placeholder="namePlaceholder" autocomplete="off" spellcheck="false">
      <input v-model="row.value" :type="row.kept && !row.value || looksSecret(row.name, row.value) ? 'password' : 'text'" :aria-label="`${row.name || noun} value`"
             :placeholder="row.kept ? '•••••••• stored, type to replace' : valuePlaceholder" autocomplete="new-password" spellcheck="false">
      <button type="button" class="icon-btn" :aria-label="`Remove ${row.name || noun}`" title="Remove" @click="rows = rows.filter((r) => r !== row)"><Icon name="x" size=".75rem" /></button>
    </div>
    <button type="button" class="link add-row" @click="rows = [...rows, newValue()]">+ Add {{ noun }}</button>
  </div>
</template>
