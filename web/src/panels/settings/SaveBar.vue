<script setup lang="ts">
/**
 * The draft pages' one Save, at the foot of the page and only while there is
 * something to save: a Save that is always there says nothing about whether
 * anything changed. The draft is shared, so it counts edits on the other
 * draft pages too.
 */
import { PANEL, usePanels } from '../../stores/panels.ts';
import { useSettingsDraft } from './draft_store.ts';

const store = useSettingsDraft();
const panels = usePanels();

async function save(event: MouseEvent) {
  const panel = (event.currentTarget as HTMLElement).closest('.set-panel');
  if (store.imageError) {
    await panels.openPanel(PANEL.MODELS);
    store.focusImageError++;
    return;
  }
  const invalid = panel?.querySelector<HTMLElement>('.settings-disclosure :invalid, input[required]:invalid');
  if (invalid) {
    for (let section = invalid.closest('details'); section; section = section.parentElement?.closest('details') ?? null) {
      section.open = true;
    }
    invalid.focus();
    if (invalid instanceof HTMLInputElement || invalid instanceof HTMLSelectElement || invalid instanceof HTMLTextAreaElement) {
      invalid.reportValidity();
    }
    return;
  }
  await store.save();
  if (store.saveMsg.startsWith("Couldn't save:")) {
    // Server errors can refer to several controls without a field identifier.
    panel?.querySelectorAll<HTMLDetailsElement>('.settings-disclosure').forEach((section) => { section.open = true; });
  }
}
</script>

<template>
  <div v-if="store.dirty && !store.saveDisabled" class="save-bar">
    <span class="save-bar-text">Unsaved changes</span>
    <span v-if="store.imageError" class="save-bar-err" role="alert">Image model {{ store.draft?.imageGeneration.models?.[store.imageError.index]?.id || store.imageError.index + 1 }} — {{ store.imageError.message }}</span>
    <span v-else-if="store.saveMsg" class="save-bar-err" role="alert">{{ store.saveMsg }}</span>
    <button type="button" @click="store.reset()">Discard</button>
    <button type="button" class="primary" @click="save">Save changes</button>
  </div>
</template>
