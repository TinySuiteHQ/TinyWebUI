<script setup lang="ts">
/**
 * The browser at work, in the chat: while the turn runs, the page it is on
 * and what it is doing there, step by step, with a picture of the page when
 * the browser sends one (TinySearch's browser_screenshots); once it is done, the pages it
 * looked at, as links. Shown in the assistant chat, where the rest of the
 * work is folded away.
 */
import { computed } from 'vue';
import type { Turn } from '../../model/turn_model.ts';
import { browserView, hostOf } from '../../model/browser_view.ts';
import Icon from '../../ui/Icon.vue';

const props = defineProps<{ turn: Turn }>();
const view = computed(() => browserView(props.turn));
const current = computed(() => {
  const steps = view.value.steps;
  return steps.findLast((s) => s.running) ?? steps.at(-1) ?? null;
});
// The page it is on: the newest step that named one.
const page = computed(() => view.value.steps.findLast((s) => s.url) ?? null);
// The last few steps, so a long session does not grow the card.
const recent = computed(() => view.value.steps.slice(-4));
const live = computed(() => !props.turn.done);
</script>

<template>
  <div v-if="live ? view.steps.length : view.pages.length" class="browser-card" :class="{ live }" role="group" aria-label="Browser">
    <div v-if="live" class="browser-bar">
      <Icon name="search" size=".9rem" />
      <span class="browser-addr" :title="page?.url ?? undefined">
        <template v-if="page?.url">{{ hostOf(page.url) }}<span v-if="page.title" class="browser-title"> · {{ page.title }}</span></template>
        <template v-else>Browser</template>
      </span>
      <span v-if="live" class="browser-dot" aria-hidden="true" />
    </div>
    <img v-if="live && turn.shot" class="browser-shot" :src="turn.shot.src" alt="What the page looks like now">
    <ol v-if="live" class="browser-steps" aria-live="polite">
      <li v-for="s in recent" :key="s.id" :class="{ now: s.id === current?.id && s.running, failed: s.failed }">{{ s.text }}{{ s.running ? '…' : '' }}</li>
    </ol>
    <div v-else-if="view.pages.length" class="browser-pages">
      <Icon name="search" size=".9rem" />
      <span class="browser-label">Looked at</span>
      <a v-for="p in view.pages" :key="p.url" :href="p.url" target="_blank" rel="noopener noreferrer" :title="p.url">{{ p.title }}</a>
    </div>
  </div>
</template>
