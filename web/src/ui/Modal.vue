<script setup lang="ts">
/**
 * A native modal dialog, open for as long as it is mounted. Escape and the
 * backdrop's cancel close it. Given a `title`, it is a card: an icon, the
 * title and a line under it, and a close button, over the slot; the slot then
 * holds the body (`.modal-body`) and its `.dialog-actions` footer. Without
 * one, the slot draws everything (the camera, the library, settings).
 *
 * While `dirty` (something typed that is not saved), a close asks first, in a
 * strip under the header: one stray Escape must not throw away a page of
 * instructions. The dialog's own Cancel asks the same way through
 * `requestClose()`.
 */
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import Icon from './Icon.vue';

const props = defineProps<{ labelledby: string, describedby?: string, title?: string, subtitle?: string, icon?: string, danger?: boolean, dirty?: boolean }>();
const emit = defineEmits<{ close: [] }>();
const el = ref<HTMLDialogElement>();
const asking = ref(false);
const keepEl = ref<HTMLButtonElement>();
let returnTo: HTMLElement | null = null;

onMounted(() => el.value?.showModal());
onBeforeUnmount(() => el.value?.close());

function requestClose() {
  if (!props.dirty) { emit('close'); return; }
  // A second Escape while asking means "no, keep it".
  if (asking.value) { keepEditing(); return; }
  returnTo = document.activeElement instanceof HTMLElement && el.value?.contains(document.activeElement) ? document.activeElement : null;
  asking.value = true;
  nextTick(() => keepEl.value?.focus());
}
function keepEditing() {
  asking.value = false;
  returnTo?.focus();
  returnTo = null;
}
// The native close (Escape) must not also reach the page's Escape handling.
function onCancel(e: Event) { e.preventDefault(); requestClose(); }

defineExpose({ requestClose });
</script>

<template>
  <dialog ref="el" :class="{ 'modal-card': title, 'modal-danger': danger }" :aria-labelledby="labelledby" :aria-describedby="describedby" @cancel="onCancel" @keydown.esc.stop>
    <header v-if="title" class="modal-head">
      <span v-if="icon" class="modal-icon" aria-hidden="true"><Icon :name="icon" size="1.125rem" /></span>
      <div class="modal-titles">
        <h2 :id="labelledby">{{ title }}</h2>
        <p v-if="subtitle" class="modal-sub">{{ subtitle }}</p>
      </div>
      <button type="button" class="icon-btn modal-close" aria-label="Close" title="Close" @click="requestClose">
        <Icon name="x" size="1rem" />
      </button>
    </header>
    <div v-if="asking" class="modal-discard" role="alert">
      <span>Discard your changes?</span>
      <span class="grow" />
      <button ref="keepEl" type="button" @click="keepEditing">Keep editing</button>
      <button type="button" class="primary danger-solid" @click="emit('close')">Discard</button>
    </div>
    <slot />
  </dialog>
</template>
