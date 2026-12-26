<script setup lang="ts">
import { useAssistant } from '../../stores/assistant.ts';
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import { useChat } from '../../stores/chat.ts';
import { useChats } from '../../stores/chats.ts';
import { usePanels } from '../../stores/panels.ts';
import { useUi } from '../../stores/ui.ts';
import { useViewer } from '../../stores/viewer.ts';
import { useStickToBottom } from './stick_to_bottom.ts';
import UserMessage from './UserMessage.vue';
import AutomationRun from './AutomationRun.vue';
import AssistantTurn from './AssistantTurn.vue';
import HistoryDialog from './HistoryDialog.vue';
import { questionSeqs, type Item, type UserItem } from '../../model/turn_model.ts';
import { isNothingToday } from '../../../../shared/assistant.ts';
import Icon from '../../ui/Icon.vue';
import { dayKey, dayLabel } from '../../core/when.ts';

const chat = useChat();
const assistants = useAssistant();
const log = ref<HTMLElement>();
const wrap = ref<HTMLElement>();
const { pinned, pin, atEnd } = useStickToBottom(log, wrap);
// Which stored question each answer belongs to: edit, delete and fork name it.
const seqs = computed(() => questionSeqs(chat.model));
const questions = computed(() => {
  const bySeq = new Map<number, UserItem>();
  if (chat.messenger) {
    for (const item of chat.model.items) {
      if (item.kind === 'user' && item.seq != null) bySeq.set(item.seq, item);
    }
  }
  return bySeq;
});
const PAGE_SIZE = 120;
const historyStart = ref<number | null>(null);
const latestStart = computed(() => Math.max(0, chat.model.items.length - PAGE_SIZE));
const start = computed(() => historyStart.value ?? latestStart.value);
const rows = computed(() => chat.model.items.slice(start.value, historyStart.value == null ? undefined : start.value + PAGE_SIZE));
watch(() => chat.transcriptTarget, (id) => {
  if (!id) return;
  pinned.value = false;
  if (rows.value.some((item) => item.id === id)) return;
  const index = chat.model.items.findIndex((item) => item.id === id);
  if (index >= 0) {
    historyStart.value = Math.min(latestStart.value, Math.max(0, index - Math.floor(PAGE_SIZE / 2)));
  }
}, { flush: 'sync' });

async function showPage(offset: number) {
  const page = chat.historyPage;
  if (offset < 0 && start.value === 0 && page?.hasEarlier) {
    if (await chat.showHistory({ before: page.start })) {
      pinned.value = false;
      historyStart.value = 0;
      if (log.value) log.value.scrollTop = 0;
    }
    return;
  }
  if (offset > 0 && start.value >= latestStart.value && page?.hasLater) {
    if (await chat.showHistory({ after: page.end })) {
      pinned.value = false;
      historyStart.value = chat.historyPage?.hasLater ? 0 : null;
      if (log.value) log.value.scrollTop = 0;
    }
    return;
  }
  const next = Math.max(0, start.value + offset);
  pinned.value = false;
  historyStart.value = next >= latestStart.value ? null : next;
  if (log.value) log.value.scrollTop = 0;
}

async function latest() {
  if (chat.historyPage?.hasLater && !await chat.showHistory()) return;
  historyStart.value = null;
  nextTick(pin);
}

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
  for (let i = start.value - 1; i >= 0; i--) {
    const item = chat.model.items[i];
    const at = atOf(item);
    if (shown(item) && at != null) { day = dayKey(at); break; }
  }
  for (const item of rows.value) {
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
watch(() => chat.model.chat.id, () => { chat.transcriptTarget = null; latest(); });
watch(() => chat.model.items.length, (n, before) => {
  const last = chat.model.items[n - 1];
  if (!chat.historyPage?.hasLater && n > before && last?.kind === 'user') latest();
});

const chats = useChats();
const panels = usePanels();
const ui = useUi();
const viewer = useViewer();
const visible = ref(!document.hidden);
const visibility = () => { visible.value = !document.hidden; };
onMounted(() => document.addEventListener('visibilitychange', visibility));
onBeforeUnmount(() => document.removeEventListener('visibilitychange', visibility));

const remoteDelivery = computed(() => chat.messenger
  ? assistants.current?.unreadThrough ?? 0
  : chat.chatId && Object.hasOwn(chats.unreadByChat, chat.chatId) ? chats.unreadByChat[chat.chatId] : 0);

// Polls announce deliveries from other tabs and automations. Load the
// transcript before acknowledging them, including when a chat stayed open.
watch([remoteDelivery, () => chat.busy, visible, () => chats.chats], () => {
  if (visible.value && chat.chatId && !chat.historyPage?.hasLater && !chat.busy && !chat.loading && remoteDelivery.value > chat.model.unreadThrough) {
    void chat.openChat(chat.chatId, { url: false, resume: true });
  }
});

const canRead = computed(() => !chat.historyPage?.hasLater && historyStart.value == null && visible.value && pinned.value && !chat.loading && !chat.busy
  && panels.open === null && !viewer.current && !(ui.narrow && (ui.drawerOpen || ui.threadInfo)));
const unreadMarker = computed(() => {
  const seq = chat.model.firstUnreadSeq;
  if (!messenger.value || seq == null) return null;
  return chat.model.items.find((item) => item.kind === 'turn' && item.done && shown(item) && item.answerSeq === seq)?.id;
});
let acknowledging = false;
let acknowledged: { id: string; through: number } | undefined;
watch([canRead, () => chat.model, () => chat.model.unreadThrough, () => chats.chats], async (_, __, cleanup) => {
  const view = chat.model;
  const id = chat.chatId;
  const through = view.unreadThrough;
  if (!id || !canRead.value || !through || (acknowledged?.id === id && through <= acknowledged.through) || acknowledging) return;
  let cancelled = false;
  cleanup(() => { cancelled = true; });
  // Let the settled answer and the final scroll adjustment paint first.
  await nextTick();
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  if (cancelled || view !== chat.model || !canRead.value || !atEnd() || acknowledging) return;
  acknowledging = true;
  try {
    await chats.markRead(id, through);
    acknowledged = { id, through };
    void chats.load();
  } catch { /* the next sidebar refresh retries a failed acknowledgement */ }
  finally { acknowledging = false; }
}, { flush: 'post', immediate: true });

defineExpose({ log });
</script>

<template>
  <!-- One box for the transcript and its pill, so the pill sits just above the composer however tall a queue or task card makes it. -->
  <div class="log-area">
    <div id="log" ref="log" :class="{ loading: chat.loading, messenger }" :aria-busy="chat.loading ? 'true' : undefined">
      <div id="wrap" ref="wrap" class="wrap">
        <div v-if="messenger && !chat.loading && !chat.model.items.length" class="messenger-hello">
          <p><strong>{{ assistants.name }}</strong></p>
          <p v-if="assistants.current?.description">{{ assistants.current.description }}</p>
          <p v-else>Send a message to get started.</p>
        </div>
        <button v-if="start > 0 || chat.historyPage?.hasEarlier" type="button" class="transcript-page" :disabled="chat.busy || Boolean(chat.loading)" @click="showPage(-PAGE_SIZE)">Earlier messages</button>
        <template v-for="item in rows" :key="`${chat.historyPage?.start ?? 0}:${item.id}`">
          <div v-if="dividers.has(item.id)" class="day-divider" role="separator"><span>{{ dividers.get(item.id) }}</span></div>
          <div v-if="unreadMarker === item.id" class="thread-unread-divider" role="separator" aria-label="New messages">New messages</div>
          <template v-if="!shown(item)" />
          <UserMessage v-else-if="item.kind === 'user'" :item="item" />
          <AutomationRun v-else-if="item.kind === 'automation'" :origin="item.origin" />
          <AssistantTurn v-else-if="item.kind === 'turn'" :turn="item" :question-seq="seqs.get(item.id) ?? null" :question="questions.get(seqs.get(item.id) ?? -1)" />
          <div v-else class="err">{{ item.text }}</div>
        </template>
        <button v-if="(historyStart != null && start < latestStart) || chat.historyPage?.hasLater" type="button" class="transcript-page transcript-next" :disabled="chat.busy || Boolean(chat.loading)" @click="showPage(PAGE_SIZE)">Newer messages</button>
      </div>
    </div>
    <Transition name="fade">
      <button v-if="(!pinned || historyStart != null || chat.historyPage?.hasLater) && !chat.empty" type="button" class="jump-latest" @click="latest">
        <Icon name="arrowDown" size="1rem" /><span>{{ chat.busy ? 'Jump to latest' : 'Back to bottom' }}</span>
      </button>
    </Transition>
  </div>
  <HistoryDialog v-if="chat.action" :action="chat.action" />
</template>
