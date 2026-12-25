<script setup lang="ts">
import { computed, onMounted, ref, shallowRef, watch } from 'vue';
import { questionSeqs, type Item } from '../../model/turn_model.ts';
import { useChat } from '../../stores/chat.ts';
import { useAssistant } from '../../stores/assistant.ts';
import { useConfig } from '../../stores/config.ts';
import { dayLabel } from '../../core/when.ts';
import { isNothingToday } from '../../../../shared/assistant.ts';
import { showStoredItem, showThreadItem } from './thread_navigation.ts';

const chat = useChat();
const stored = shallowRef<Item[]>();
const historyError = ref('');
watch(() => [chat.chatId, chat.busy, chat.historyPage?.hasEarlier, chat.historyPage?.hasLater] as const,
  async ([id, busy, earlier, later], _, cleanup) => {
    if (!id || (!earlier && !later)) { stored.value = undefined; return; }
    if (busy) return;
    const ctrl = new AbortController();
    cleanup(() => ctrl.abort());
    historyError.value = '';
    try {
      const items = await chat.storedItems(id, ctrl.signal);
      if (!ctrl.signal.aborted) stored.value = items;
    } catch {
      if (!ctrl.signal.aborted) historyError.value = 'Could not load earlier messages.';
    }
  }, { immediate: true });
const thread = computed(() => stored.value ?? chat.model.items);
const sequence = computed(() => questionSeqs({ items: thread.value }));

const assistant = useAssistant();
const config = useConfig();
const emit = defineEmits<{ close: [] }>();
const input = ref<HTMLInputElement>();
const query = ref('');
const selected = ref(0);
const showResults = ref(true);
const messages = computed(() => thread.value.flatMap((item) => {
  if (item.kind === 'user') return [{ id: item.id, who: 'You', answer: false, at: item.at, text: item.text }];
  if (item.kind !== 'turn' || !item.done || isNothingToday(item.answer)) return [];
  const notes = config.cfg?.progressUpdates ? item.activity.flatMap((entry) => entry.kind === 'note' && !entry.draft ? [entry.text] : []) : [];
  return [...notes, item.answer].filter(Boolean).map((text) => ({ id: item.id, who: assistant.name, answer: true, at: item.answeredAt, text }));
}).reverse());
const results = computed(() => {
  const term = query.value.trim().toLocaleLowerCase();
  if (!term) return [];
  return messages.value.flatMap((message) => {
    const at = message.text.toLocaleLowerCase().indexOf(term);
    if (at < 0) return [];
    return [{ ...message, before: message.text.slice(Math.max(0, at - 45), at),
      match: message.text.slice(at, at + term.length), after: message.text.slice(at + term.length, at + term.length + 75) }];
  });
});
const offset = computed(() => Math.floor(selected.value / 8) * 8);
watch(query, () => { selected.value = 0; showResults.value = true; });
onMounted(() => input.value?.focus());
function move(delta: number) {
  if (results.value.length) selected.value = (selected.value + delta + results.value.length) % results.value.length;
}
async function jump(index: number) {
  const hit = results.value[index];
  if (!hit) return;
  selected.value = index;
  showResults.value = false;
  const seq = sequence.value.get(hit.id);
  if (seq != null) await showStoredItem(seq, hit.answer, hit.match);
  else await showThreadItem(hit.id, hit.match);
}
</script>

<template>
  <section id="threadSearch" class="thread-search" aria-label="Find in conversation" @keydown.esc.stop="emit('close')">
    <form class="thread-search-bar" @submit.prevent="jump(selected)">
      <input ref="input" v-model="query" type="search" aria-label="Find in conversation" placeholder="Find in conversation"
             @keydown.down.prevent="move(1)" @keydown.up.prevent="move(-1)">
      <button type="button" aria-label="Previous result" :disabled="!results.length" @click="move(-1); jump(selected)">&#8593;</button>
      <button type="button" aria-label="Next result" :disabled="!results.length" @click="move(1); jump(selected)">&#8595;</button>
      <button type="button" @click="emit('close')">Close</button>
    </form>
    <p v-if="historyError" role="status">{{ historyError }}</p>
    <p v-else-if="query.trim()" class="meta" role="status">{{ results.length ? (selected + 1) + ' of ' + results.length : 'No matches' }}</p>
    <button v-if="!showResults && results.length" type="button" @click="showResults = true">Show results</button>
    <ul v-if="showResults" class="thread-search-results">
      <li v-for="(hit, i) in results.slice(offset, offset + 8)" :key="offset + i">
        <button type="button" :aria-current="offset + i === selected ? 'true' : undefined" @click="jump(offset + i)">
          <strong>{{ hit.who }}</strong><span v-if="hit.at != null" class="meta"> {{ dayLabel(hit.at) }}</span>
          <span class="thread-search-excerpt">{{ hit.before }}<mark>{{ hit.match }}</mark>{{ hit.after }}</span>
        </button>
      </li>
    </ul>
  </section>
</template>
