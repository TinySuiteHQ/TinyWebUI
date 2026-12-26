<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { isNothingToday } from '../../../../shared/assistant.ts';
import { questionSeqs, type Item } from '../../model/turn_model.ts';
import { useChat } from '../../stores/chat.ts';
import { useConfig } from '../../stores/config.ts';
import Icon from '../../ui/Icon.vue';
import { revealStoredItem, revealThreadItem } from './thread_navigation.ts';
import { matchRanges, SEARCH_BODIES, searchBody, searchableMarkdown, searchPattern } from './thread_search.ts';

const chat = useChat();
const config = useConfig();
const emit = defineEmits<{ close: [] }>();
const input = ref<HTMLInputElement>();
const query = ref('');
const term = computed(() => query.value.trim());
const pattern = computed(() => term.value ? searchPattern(term.value) : null);

const stored = shallowRef<Item[]>();
const historyState = ref<'ready' | 'loading' | 'error'>('ready');
const paged = computed(() => Boolean(chat.historyPage?.hasEarlier || chat.historyPage?.hasLater));
watch([() => chat.chatId, paged, () => chat.busy, () => chat.historyRefresh],
  async ([id, hasMore, busy], previous, cleanup) => {
    if (!id || !hasMore) {
      stored.value = undefined;
      historyState.value = 'ready';
      return;
    }
    if (busy && stored.value && id === previous?.[0]) return;
    const ctrl = new AbortController();
    cleanup(() => ctrl.abort());
    historyState.value = 'loading';
    try {
      const items = await chat.storedItems(id, ctrl.signal);
      if (ctrl.signal.aborted) return;
      stored.value = items;
      historyState.value = 'ready';
    } catch {
      if (!ctrl.signal.aborted) historyState.value = 'error';
    }
  }, { immediate: true });

type Message = { id: string; seq: number | null; answer: boolean; note: number; text: string };
const messages = computed(() => {
  const thread = stored.value ?? chat.model.items;
  const sequence = questionSeqs({ items: thread });
  const updates = config.cfg?.progressUpdates === true;
  const indexed: Message[] = [];
  for (const item of thread) {
    const seq = sequence.get(item.id) ?? null;
    if (item.kind === 'user') indexed.push({ id: item.id, seq, answer: false, note: 0, text: item.text });
    if (item.kind !== 'turn' || !item.done || isNothingToday(item.answer)) continue;
    const add = (text: string, note: number) => indexed.push({
      id: item.id, seq, answer: true, note, text: searchableMarkdown(text)
    });
    let note = 0;
    if (updates) {
      for (const entry of item.activity) if (entry.kind === 'note' && !entry.draft) add(entry.text, ++note);
    }
    if (item.answer) add(item.answer, 0);
  }
  return indexed;
});

const results = computed(() => {
  if (!pattern.value || historyState.value !== 'ready') return [];
  const matches: { message: Message; occurrence: number }[] = [];
  for (const message of messages.value) {
    let occurrence = 0;
    for (const _ of message.text.matchAll(pattern.value)) matches.push({ message, occurrence: occurrence++ });
  }
  return matches;
});
const fromNewest = ref(0);
const selected = computed(() => results.value.length ? Math.max(0, results.value.length - 1 - fromNewest.value) : -1);
const hit = computed(() => results.value[selected.value]);
watch(term, () => { fromNewest.value = 0; }, { flush: 'sync' });

function move(delta: number) {
  const total = results.value.length;
  if (total > 1) fromNewest.value = (total - 1 - selected.value + delta + total) % total;
}

const jumpError = ref('');
let log: HTMLElement | null = null;
let observer: MutationObserver | undefined;
let frame = 0;
let active: { row: HTMLElement; body: Element; occurrence: number } | undefined;

function clearActive() {
  active?.row.classList.remove('thread-search-target');
  active = undefined;
}

function paint(): Range | undefined {
  const termPattern = pattern.value;
  const highlights = CSS.highlights;
  highlights?.delete('thread-matches');
  highlights?.delete('thread-current-match');
  if (!log || !termPattern || !results.value.length) return;
  const matches = highlights && new Highlight();
  let current: Range | undefined;
  for (const body of log.querySelectorAll(SEARCH_BODIES)) {
    const ranges = matchRanges(body, termPattern);
    const activeRange = body === active?.body ? ranges[active.occurrence] : undefined;
    for (const range of ranges) {
      if (range === activeRange) current = range;
      else matches?.add(range);
    }
  }
  if (matches) highlights.set('thread-matches', matches);
  if (highlights && current) highlights.set('thread-current-match', new Highlight(current));
  return current;
}

onMounted(() => {
  input.value?.focus();
  log = document.getElementById('log');
  observer = new MutationObserver(() => {
    if (frame || !results.value.length) return;
    frame = requestAnimationFrame(() => { frame = 0; paint(); });
  });
  if (log) observer.observe(log, { subtree: true, childList: true, characterData: true });
});

onBeforeUnmount(() => {
  observer?.disconnect();
  cancelAnimationFrame(frame);
  clearActive();
  CSS.highlights?.delete('thread-matches');
  CSS.highlights?.delete('thread-current-match');
});

watch([pattern, hit], async ([, match], _, cleanup) => {
  clearActive();
  paint();
  jumpError.value = '';
  if (!match) return;
  const ctrl = new AbortController();
  cleanup(() => ctrl.abort());
  const { message, occurrence } = match;
  const id = message.seq == null ? message.id : await revealStoredItem(message.seq, message.answer, ctrl.signal);
  if (message.seq == null) await revealThreadItem(message.id);
  if (ctrl.signal.aborted) return;
  const row = id == null ? null : log?.querySelector<HTMLElement>(`[data-item="${CSS.escape(id)}"]`);
  const body = row && searchBody(row, message.answer, message.note);
  if (!log || !row || !body) {
    jumpError.value = chat.busy ? 'Wait for the reply to finish to open this match.' : 'Could not open this match.';
    return;
  }
  // An off-screen row may still have its placeholder size when the text range is measured.
  active = { row, body, occurrence };
  row.classList.add('thread-search-target');
  const range = paint();
  const rect = range?.getClientRects()[0] ?? row.getBoundingClientRect();
  const horizontal = range?.startContainer.parentElement?.closest('pre, table');
  if (horizontal && horizontal.scrollWidth > horizontal.clientWidth) {
    const box = horizontal.getBoundingClientRect();
    if (rect.left < box.left || rect.right > box.right) {
      horizontal.scrollLeft += rect.left - box.left + (rect.width - horizontal.clientWidth) / 2;
    }
  }
  const viewport = log.getBoundingClientRect();
  log.scrollTop += rect.top - viewport.top + (rect.height - log.clientHeight) / 2;
}, { flush: 'post' });
</script>

<template>
  <section id="threadSearch" class="thread-search" aria-label="Find in conversation" @keydown.esc.stop.prevent="emit('close')">
    <form class="thread-search-bar" @submit.prevent="move(-1)">
      <input ref="input" v-model="query" type="search" aria-label="Find in conversation" placeholder="Find in conversation"
             @keydown.down.prevent="move(-1)" @keydown.up.prevent="move(1)" @keydown.shift.enter.prevent="move(1)">
      <span v-if="term" class="thread-search-count meta" role="status">
        {{ historyState === 'loading' ? 'Searching…' : historyState === 'ready' ? `${selected + 1}/${results.length}` : '' }}
      </span>
      <button type="button" class="icon-btn" title="Previous match" aria-label="Previous match" :disabled="results.length < 2" @click="move(1)">
        <Icon name="chevronUp" />
      </button>
      <button type="button" class="icon-btn" title="Next match" aria-label="Next match" :disabled="results.length < 2" @click="move(-1)">
        <Icon name="chevronDown" />
      </button>
      <button type="button" class="icon-btn" title="Close search" aria-label="Close search" @click="emit('close')"><Icon name="x" /></button>
    </form>
    <p v-if="term && (historyState === 'error' || jumpError)" class="meta" role="status">
      {{ historyState === 'error' ? 'Could not search earlier messages.' : jumpError }}
    </p>
  </section>
</template>
