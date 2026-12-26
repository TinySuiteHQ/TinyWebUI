<script setup lang="ts">
/**
 * One run of the agent's work, behind one row: a turn draws one per stretch
 * between the things the model said to the person (segments() in turn_model),
 * a messenger thread one for the whole turn. While it is the live run with
 * nothing else to read, the row is the status line ("Searching… · 23s");
 * settled, it is a recap ("Worked for 1m 12s · 3 tools"). The body --
 * reasoning, tool calls, narration, per-round usage -- is mounted only while open.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { Entry } from '../../model/turn_model.ts';
import { took } from '../../core/when.ts';
import ToolStep from './ToolStep.vue';
import UsageLine from './UsageLine.vue';
import Markdown from '../Markdown.vue';
import Icon from '../../ui/Icon.vue';

const props = defineProps<{
  entries: Entry[],
  startedAt: number | null, endedAt: number | null,
  /** The run being worked on now with nothing else to read: the row is the status line. */
  live: boolean,
  /** The turn is still running, and this is its newest run. */
  working: boolean,
  status: string | null
}>();
const open = ref(false);

const tools = computed(() => props.entries.filter((e) => e.kind === 'tool').length);
const steps = computed(() => props.entries.filter((e) => e.kind !== 'usage').length);

// The live row counts up, rounded, from a clock that runs only while it is live.
const now = ref(Date.now());
let tick: ReturnType<typeof setInterval> | null = null;
function stopTick() { if (tick) clearInterval(tick); tick = null; }
watch(() => props.live && props.startedAt != null, (on) => {
  stopTick();
  if (on) { now.value = Date.now(); tick = setInterval(() => { now.value = Date.now(); }, 1000); }
}, { immediate: true });
onBeforeUnmount(stopTick);
const elapsed = computed(() => took(props.startedAt, now.value));

const thoughtLabel = (e: { startedAt: number | null, endedAt: number | null }) => {
  if (!e.endedAt && props.working) return 'Thinking…';
  const t = took(e.startedAt, e.endedAt);
  return t ? `Thought for ${t}` : 'Reasoning';
};

const liveCount = computed(() => [steps.value ? `${steps.value} step${steps.value === 1 ? '' : 's'}` : '', elapsed.value].filter(Boolean).join(' · '));

/** What the settled row says: how long, then what it was. */
const label = computed(() => {
  const { startedAt: from, endedAt: to } = props;
  // Under a tenth of a second is events landing together (a rejoin), not a timing.
  const t = took(from, to) || (from != null && to != null && to - from >= 100 ? 'under a second' : '');
  if (!t) return 'Activity';
  return tools.value || props.entries.some((e) => e.kind === 'note') ? `Worked for ${t}` : `Thought for ${t}`;
});
const recap = computed(() => {
  if (tools.value) return `${tools.value} tool${tools.value === 1 ? '' : 's'}`;
  const notes = props.entries.filter((e) => e.kind === 'note').length;
  if (notes) return `${notes} note${notes === 1 ? '' : 's'}`;
  // "Thought for 8s" says it all; without a time, say what is behind the row.
  return label.value === 'Activity' && props.entries.some((e) => e.kind === 'reasoning') ? 'reasoning' : '';
});
</script>

<template>
  <div class="activity" :class="{ open, live, working }">
    <button type="button" class="activity-row" :aria-expanded="open" :disabled="!steps"
            :aria-label="live ? `${status || 'Working'} — show activity` : 'Show activity'" @click="open = !open">
      <template v-if="live">
        <span class="status-dot" aria-hidden="true" />
        <span class="status-line" role="status" aria-live="polite">{{ status || 'Working…' }}</span>
        <span v-if="liveCount" class="activity-count">{{ liveCount }}</span>
      </template>
      <template v-else>
        <span v-if="working" class="status-dot small" aria-hidden="true" />
        <Icon v-else name="steps" size=".95rem" />
        <span class="activity-label">{{ label }}</span>
        <span v-if="recap" class="activity-count">{{ recap }}</span>
      </template>
      <Icon v-if="steps" class="chev" name="chevronRight" size=".875rem" />
    </button>
    <div v-if="open" class="activity-body">
      <template v-for="e in entries" :key="e.id">
        <details v-if="e.kind === 'reasoning'" class="thought" :open="!e.endedAt && working">
          <summary>
            <Icon name="steps" size=".875rem" />{{ thoughtLabel(e) }}
            <Icon class="chev" name="chevronRight" size=".875rem" />
          </summary>
          <div class="thought-body">{{ e.text }}</div>
        </details>
        <ToolStep v-else-if="e.kind === 'tool'" :step="e" />
        <div v-else-if="e.kind === 'note'" class="activity-note"><Markdown :text="e.text" /></div>
        <UsageLine v-else :raws="[e.raw]" />
      </template>
    </div>
  </div>
</template>
