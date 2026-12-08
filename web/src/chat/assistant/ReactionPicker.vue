<script setup lang="ts">
/** The smile beside a message in the assistant chat: a row of reactions to pick one from. */
import { onBeforeUnmount, ref, watch } from 'vue';
import { REACTIONS } from '../../../../shared/assistant.ts';
import Icon from '../../ui/Icon.vue';
import Popover from '../../ui/Popover.vue';

defineProps<{ current?: string }>();
const emit = defineEmits<{ pick: [emoji: string] }>();
const open = ref(false);
const wrap = ref<HTMLElement>();
const pop = ref<InstanceType<typeof Popover>>();

function pick(emoji: string) { open.value = false; emit('pick', emoji); }
function onDocPointer(e: PointerEvent) {
  const t = e.target as Node;
  if (!wrap.value?.contains(t) && !pop.value?.el?.contains(t)) open.value = false;
}
function onDocKey(e: KeyboardEvent) { if (e.key === 'Escape') { e.stopPropagation(); open.value = false; } }
watch(open, (on) => {
  const act = on ? 'addEventListener' : 'removeEventListener';
  document[act]('pointerdown', onDocPointer as EventListener);
  document[act]('keydown', onDocKey as EventListener, true);
});
onBeforeUnmount(() => { open.value = false; });
</script>

<template>
  <span ref="wrap" class="react-anchor">
    <button type="button" class="icon-btn" title="React" aria-label="React" aria-haspopup="menu" :aria-expanded="open"
            @click.stop="open = !open"><Icon name="smile" size="1rem" /></button>
    <Popover v-if="open" ref="pop" side="left" class="react-menu" aria-label="Reactions">
      <div class="react-row" role="menu">
        <button v-for="e in REACTIONS" :key="e" type="button" role="menuitemradio" class="react-option"
                :class="{ on: e === current }" :aria-checked="e === current" :aria-label="`React ${e}`" @click="pick(e)">{{ e }}</button>
      </div>
    </Popover>
  </span>
</template>
