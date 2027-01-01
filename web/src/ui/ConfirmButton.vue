<script setup lang="ts">
/**
 * A button for what cannot be taken back: the first click arms it and says so,
 * the second does it. A press elsewhere, Escape or tabbing away disarms it.
 * `hint` is what the person should know first, shown once armed.
 * When there is a choice to make or a count to show before it, use a dialog.
 */
import { onBeforeUnmount, ref, useId, watch } from 'vue';
import Icon from './Icon.vue';

defineOptions({ inheritAttrs: false });
const props = withDefaults(defineProps<{ label: string, /** The verb in "Click again to …". */ verb?: string, hint?: string, /** As a menu's row, with its icon. */ menu?: boolean }>(), { verb: 'delete' });
const emit = defineEmits<{ confirm: [] }>();

/** The second click of a double-click is not a second decision. */
const DOUBLE_CLICK_MS = 300;
const armed = ref(false);
const button = ref<HTMLButtonElement>();
const hintId = useId();
let armedAt = 0;

function click() {
  if (!armed.value) { armed.value = true; armedAt = performance.now(); return; }
  if (performance.now() - armedAt < DOUBLE_CLICK_MS) return;
  armed.value = false;
  emit('confirm');
}
function onPointer(e: PointerEvent) { if (!button.value?.contains(e.target as Node)) armed.value = false; }
// Before a dialog around it hears the key: Escape disarms, and does not close the dialog.
function onKey(e: KeyboardEvent) {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  armed.value = false;
}
function stop() {
  document.removeEventListener('pointerdown', onPointer, true);
  document.removeEventListener('keydown', onKey, true);
}
// Listening only while armed: a page can hold one per row.
watch(armed, (on) => {
  stop();
  if (!on) return;
  document.addEventListener('pointerdown', onPointer, true);
  document.addEventListener('keydown', onKey, true);
}, { flush: 'sync' });
// The same button now stands for something else: that was not what was armed.
watch(() => props.label, () => { armed.value = false; });
onBeforeUnmount(stop);
</script>

<template>
  <button ref="button" type="button" :class="menu ? 'pop-item pop-danger' : undefined" :role="menu ? 'menuitem' : undefined"
          :aria-describedby="armed && hint ? hintId : undefined" v-bind="$attrs" @click="click" @blur="armed = false">
    <template v-if="menu"><Icon :name="armed ? 'check' : 'trash'" /><span class="pop-name">{{ armed ? `Click again to ${verb}` : label }}</span></template>
    <template v-else>{{ armed ? `Click again to ${verb}` : label }}</template>
  </button>
  <small v-if="armed && hint" :id="hintId" class="confirm-hint" :class="{ 'in-menu': menu }" role="status">{{ hint }}</small>
</template>
