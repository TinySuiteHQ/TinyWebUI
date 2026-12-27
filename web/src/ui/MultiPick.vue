<script setup lang="ts">
/**
 * Several picked out of a list: the picked ones as chips, the rest in a
 * searchable menu. A picked value that is not in the list stays, marked, until
 * someone removes it: what it names may only be missing for now. `complete`
 * says the list has been read, so that nothing is called missing before.
 */
import { computed, nextTick, ref } from 'vue';
import Icon from './Icon.vue';
import Popover from './Popover.vue';
import { useMenu } from './use_menu.ts';

export interface PickOption { value: string, note?: string, /** Said of a picked one that will not work right now. */ warn?: string }

const props = withDefaults(defineProps<{
  modelValue: string[], options: PickOption[], label: string, placeholder: string,
  missing: string, complete?: boolean, disabled?: boolean
}>(), { complete: true, disabled: false });
const emit = defineEmits<{ 'update:modelValue': [string[]] }>();
const { open, root, pop } = useMenu();
const query = ref('');
const searchEl = ref<HTMLInputElement>();

const absent = computed(() => (props.complete ? props.modelValue.filter((v) => !props.options.some((o) => o.value === v)) : []));
const hits = computed(() => {
  const q = query.value.trim().toLowerCase();
  return q ? props.options.filter((o) => o.value.toLowerCase().includes(q)) : props.options;
});
const noteOf = (v: string) => (absent.value.includes(v) ? props.missing : props.options.find((o) => o.value === v)?.warn);

function toggle(value: string) {
  const on = new Set(props.modelValue);
  if (!on.delete(value)) on.add(value);
  // In the list's order, so taking one off and putting it back is no change.
  const known = props.options.map((o) => o.value);
  emit('update:modelValue', [...known.filter((v) => on.has(v)), ...[...on].filter((v) => !known.includes(v))]);
}
function openMenu() {
  open.value = !open.value;
  query.value = '';
  if (open.value) void nextTick(() => searchEl.value?.focus());
}
function onEnter() { const first = hits.value[0]; if (query.value.trim() && first) { toggle(first.value); query.value = ''; } }
</script>

<template>
  <div>
    <div ref="root" class="multi-pick" role="group" :aria-label="label">
      <span v-for="v in modelValue" :key="v" class="pick-chip" :class="{ missing: absent.includes(v) }" :title="noteOf(v)">
        <span>{{ v }}</span>
        <button v-if="!disabled" type="button" :aria-label="`Remove ${v}`" @click="toggle(v)"><Icon name="x" size=".625rem" /></button>
      </span>
      <button v-if="!disabled" type="button" class="pick-open" aria-haspopup="menu" :aria-expanded="open" @click="openMenu">{{ placeholder }}</button>
      <Popover v-if="open" ref="pop" side="left" class="pick-menu" :aria-label="label">
        <input ref="searchEl" v-model="query" class="pop-search" type="search" :aria-label="placeholder" :placeholder="placeholder" @keydown.enter.prevent="onEnter">
        <div class="pop-scroll">
          <button v-for="o in hits" :key="o.value" type="button" class="pop-item" role="menuitemcheckbox" :aria-checked="modelValue.includes(o.value)" @click="toggle(o.value)">
            <span class="pick-mark"><Icon v-if="modelValue.includes(o.value)" name="check" size=".875rem" /></span>
            <span class="pop-name">{{ o.value }}</span>
            <span v-if="o.note" class="pop-meta">{{ o.note }}</span>
          </button>
          <div v-if="!hits.length" class="pop-note">{{ options.length ? 'Nothing matches.' : 'There is nothing to pick yet.' }}</div>
        </div>
      </Popover>
    </div>
    <p v-if="absent.length" class="pick-warn">{{ missing }}: {{ absent.join(', ') }}. Kept until you remove {{ absent.length === 1 ? 'it' : 'them' }}.</p>
  </div>
</template>
