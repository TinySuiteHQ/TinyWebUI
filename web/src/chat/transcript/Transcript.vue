<script setup lang="ts">
import { useAssistant } from '../../stores/assistant.ts';
import { computed, nextTick, ref, watch } from 'vue';
import { useChat } from '../../stores/chat.ts';
import { useStickToBottom } from './stick_to_bottom.ts';
import UserMessage from './UserMessage.vue';
import AutomationRun from './AutomationRun.vue';
import AssistantTurn from './AssistantTurn.vue';
import HistoryDialog from './HistoryDialog.vue';
import { questionSeqs, type Item } from '../../model/turn_model.ts';
import { isNothingToday } from '../../../../shared/assistant.ts';
import Icon from '../../ui/Icon.vue';
import { dayKey, dayLabel } from '../../core/when.ts';

const chat = useChat();
const assistants = useAssistant();
const log = ref<HTMLElement>();
const wrap = ref<HTMLElement>();
const { pinned, pin } = useStickToBottom(log, wrap);
// Which stored question each answer belongs to: edit, delete and fork name it.
const seqs = computed(() => questionSeqs(chat.model));

// The assistant chat reads like a messenger: a check-in's prompt is not shown,
// and one that found nothing to say leaves no trace at all.
const messenger = computed(() => chat.messenger);
const shown = (item: Item) => !messenger.value || (item.kind !== 'automation'
  && !(item.kind === 'turn' && item.done && isNothingToday(item.answer) && !item.pending.length && !item.errors.length));

/** When an item happened: a message when it was sent, a turn when it answered (or began). */
function atOf(item: Item): number | null {
  if (item.kind === 'user' || item.kind === 'automation') return item.at;
  if (item.kind === 'turn') return item.answeredAt ?? item.startedAt;
  return null;
}
/**
 * The messenger's day dividers: over the first shown item of each day, what
 * day it is. Keyed by item id. An item with no time (an old row) joins the
 * day before it.
 */
const dividers = computed(() => {
  const out = new Map<string, string>();
  if (!messenger.value) return out;
  let day: string | null = null;
  for (const item of chat.model.items) {
    if (!shown(item)) continue;
    const at = atOf(item);
    if (at == null) continue;
    const key = dayKey(at);
    if (key !== day) out.set(item.id, dayLabel(at));
    day = key;
  }
  return out;
});

// A chat switch always lands on the newest message, whatever the chat before
// it was scrolled to; so does sending, which is a clear "show me the reply".
watch(() => chat.model, () => nextTick(pin));
watch(() => chat.model.items.length, (n, before) => {
  const last = chat.model.items[n - 1];
  if (n > before && last?.kind === 'user') pin();
});

defineExpose({ log });
</script>

<template>
  <!-- One box for the transcript and its pill, so the pill sits just above the composer however tall a queue or task card makes it. -->
  <div class="log-area">
    <div id="log" ref="log" :class="{ loading: chat.loading, messenger }" :aria-busy="chat.loading ? 'true' : undefined">
      <div id="wrap" ref="wrap" class="wrap">
        <div v-if="messenger && !chat.model.items.length" class="messenger-hello">
          <p v-if="!assistants.current || assistants.current.builtin">Hi, I'm {{ assistants.name }}! Tell me about yourself and what you're into: I'll remember, keep an eye out, and message you when I find something good.</p>
          <p v-else>Hi, I'm {{ assistants.name }}!{{ assistants.current.description ? ` ${assistants.current.description}.` : '' }} What can I do for you?</p>
        </div>
        <template v-for="item in chat.model.items" :key="item.id">
          <div v-if="dividers.has(item.id)" class="day-divider" role="separator"><span>{{ dividers.get(item.id) }}</span></div>
          <template v-if="!shown(item)" />
          <UserMessage v-else-if="item.kind === 'user'" :item="item" />
          <AutomationRun v-else-if="item.kind === 'automation'" :origin="item.origin" />
          <AssistantTurn v-else-if="item.kind === 'turn'" :turn="item" :question-seq="seqs.get(item.id) ?? null" />
          <div v-else class="err">{{ item.text }}</div>
        </template>
      </div>
    </div>
    <Transition name="fade">
      <button v-if="!pinned && !chat.empty" type="button" class="jump-latest" @click="pin">
        <Icon name="arrowDown" size="1rem" /><span>{{ chat.busy ? 'Jump to latest' : 'Back to bottom' }}</span>
      </button>
    </Transition>
  </div>
  <HistoryDialog v-if="chat.action" :action="chat.action" />
</template>
