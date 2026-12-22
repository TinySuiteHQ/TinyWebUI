<script setup lang="ts">
/**
 * The conversation minimap: one flat tick per question on the right edge. At
 * rest it is just marks; hovering or focusing one shows its question, and a
 * click jumps the transcript there.
 *
 * A long chat has more questions than the edge has room for, and a column of
 * ticks taller than the window ran off both ends of it. So the ticks sit in a
 * strip of capped height that scrolls on its own, fades at whichever end has
 * more, and follows the reader: the question on screen is marked and kept in
 * view. The tip is drawn outside the strip, which would clip it.
 *
 * Not in an assistant thread: that is one running conversation, read by its
 * day chips, and a tick per message there is noise rather than a map.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { revealThreadItem } from '../assistant/thread_navigation.ts';
import { useChat } from '../../stores/chat.ts';

const chat = useChat();
const questions = computed(() => chat.model.items.flatMap((i) => (i.kind === 'user'
  ? [{ id: i.id, text: (i.text || '(attached document)').replace(/\s+/g, ' ').trim() }] : [])));
const shown = computed(() => !chat.messenger && questions.value.length > 1);

const rail = ref<HTMLElement>();
const strip = ref<HTMLElement>();
/** The question the reader is at: the last one whose top has scrolled past the upper third of the log. */
const here = ref<string | null>(null);
/** Which ends of the strip have ticks scrolled out of sight. */
const more = ref({ above: false, below: false });
const tip = ref<{ text: string, y: number } | null>(null);

const logEl = () => document.getElementById('log');
const itemEl = (id: string) => logEl()?.querySelector<HTMLElement>(`[data-item="${id}"]`) ?? null;

async function jump(id: string) {
  await revealThreadItem(id);
  const el = itemEl(id);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  // Turns not drawn yet count at an estimated height (content-visibility in
  // chat.css), so a long jump can land a little off: settle on the real spot
  // once the scroll stops and they have been drawn.
  logEl()?.addEventListener('scrollend', () => el.scrollIntoView({ block: 'start' }), { once: true });
}

/* ---------- following the reader ---------- */

// Questions are in page order, so the one the reader is at is found by
// halving: a scroll frame reads a handful of positions, not every question's.
function locate() {
  const log = logEl();
  const mounted = new Set(Array.from(log?.querySelectorAll<HTMLElement>('.msg.user[data-item]') ?? [], (el) => el.dataset.item));
  const list = questions.value.filter((q) => mounted.has(q.id));
  if (!log || !list.length) return;
  const line = log.getBoundingClientRect().top + log.clientHeight / 3;
  let lo = 0;
  let hi = list.length - 1;
  let found = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const top = itemEl(list[mid]!.id)?.getBoundingClientRect().top;
    if (top !== undefined && top <= line) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  here.value = list[found]?.id ?? null;
}

function measure() {
  const s = strip.value;
  if (!s) return;
  more.value = { above: s.scrollTop > 1, below: s.scrollTop + s.clientHeight < s.scrollHeight - 1 };
}

// Keep the marked tick in the middle of the strip. Set on the strip itself:
// scrollIntoView would scroll the transcript and the page along with it.
watch(here, (id) => nextTick(() => {
  const s = strip.value;
  const tick = id ? s?.querySelector<HTMLElement>(`[data-q="${id}"]`) : null;
  if (!s || !tick || s.scrollHeight <= s.clientHeight) return;
  s.scrollTo({ top: tick.offsetTop - s.clientHeight / 2 + tick.offsetHeight / 2 });
}));

let frame = 0;
const onScroll = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; locate(); }); };
let watched: HTMLElement | null = null;
function follow() {
  const log = logEl();
  if (log === watched) return;
  watched?.removeEventListener('scroll', onScroll);
  watched = log;
  watched?.addEventListener('scroll', onScroll, { passive: true });
}
// A new chat, a new question, or the outline appearing: look again once it is drawn.
watch(() => [shown.value, questions.value.length, chat.chatId], () => nextTick(() => { follow(); locate(); measure(); }));
onMounted(() => { follow(); locate(); measure(); });
onBeforeUnmount(() => { watched?.removeEventListener('scroll', onScroll); cancelAnimationFrame(frame); });

/* ---------- the tip ---------- */

function showTip(e: Event, text: string) {
  const btn = e.currentTarget as HTMLElement;
  const box = rail.value?.getBoundingClientRect();
  if (!box) return;
  const r = btn.getBoundingClientRect();
  tip.value = { text, y: r.top + r.height / 2 - box.top };
}
const hideTip = () => { tip.value = null; };
</script>

<template>
  <aside v-if="shown" id="chatOutline" ref="rail" class="outline-rail">
    <div ref="strip" class="outline-strip" :class="{ 'more-above': more.above, 'more-below': more.below }" @scroll="measure(); hideTip()">
      <button v-for="q in questions" :key="q.id" type="button" class="outline-tick" :class="{ here: q.id === here }" :data-q="q.id"
              :aria-label="q.text" :aria-current="q.id === here ? 'location' : undefined"
              @click="jump(q.id)" @mouseenter="showTip($event, q.text)" @mouseleave="hideTip" @focus="showTip($event, q.text)" @blur="hideTip">
        <span class="bar" />
      </button>
    </div>
    <span v-if="tip" class="outline-tip" aria-hidden="true" :style="{ top: `${tip.y}px` }">{{ tip.text }}</span>
  </aside>
</template>
