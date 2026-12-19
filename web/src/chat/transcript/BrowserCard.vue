<script setup lang="ts">
/**
 * The browser at work, in the chat: while the turn runs, the page it is on
 * and what it is doing there, step by step, with a picture of the page when
 * the browser sends one (TinySearch's browser_screenshots); once it is done,
 * "Looked at" and the number of pages, opening to the pages as links and
 * what it searched for. Shown in the assistant chat, where the rest of the
 * work is folded away.
 */
import { computed } from 'vue';
import type { Turn } from '../../model/turn_model.ts';
import { browserView, hostOf } from '../../model/browser_view.ts';
import Icon from '../../ui/Icon.vue';
import SiteIcon from '../../ui/SiteIcon.vue';
import { siteOf } from '../../model/sources.ts';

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
// The first few sites it looked at, each once, for the folded line.
const faces = computed(() => [...new Set(view.value.pages.map((p) => siteOf(p.url)).filter(Boolean))].slice(0, 4));
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
// "Looked at 3 pages · 2 searches", or "Searched twice" when it only searched.
const looked = computed(() => {
  const pages = view.value.pages.length, searches = view.value.searches.length;
  if (!pages) return searches === 1 ? 'Searched once' : searches === 2 ? 'Searched twice' : `Searched ${searches} times`;
  return [`Looked at ${count(pages, 'page', 'pages')}`, searches ? count(searches, 'search', 'searches') : ''].filter(Boolean).join(' · ');
});
</script>

<template>
  <div v-if="live ? view.steps.length : view.pages.length || view.searches.length" class="browser-card" :class="{ live }" role="group" aria-label="Browser">
    <template v-if="live">
      <div class="browser-bar">
        <Icon name="search" size=".9rem" />
        <span class="browser-addr" :title="page?.url ?? undefined">
          <template v-if="page?.url">{{ hostOf(page.url) }}<span v-if="page.title" class="browser-title"> · {{ page.title }}</span></template>
          <template v-else>Browser</template>
        </span>
        <span class="browser-dot" aria-hidden="true" />
      </div>
      <img v-if="turn.shot" class="browser-shot" :src="turn.shot.src" alt="What the page looks like now">
      <ol class="browser-steps" aria-live="polite">
        <li v-for="s in recent" :key="s.id" :class="{ now: s.id === current?.id && s.running, failed: s.failed }">{{ s.text }}{{ s.running ? '…' : '' }}</li>
      </ol>
    </template>
    <details v-else class="browser-pages">
      <summary>
        <Icon name="search" size=".9rem" /><span>{{ looked }}</span>
        <span v-if="faces.length" class="site-stack" aria-hidden="true"><SiteIcon v-for="h in faces" :key="h" :host="h" /></span>
      </summary>
      <div class="browser-links">
        <span v-for="q in view.searches" :key="`q:${q}`" class="browser-search">“{{ q }}”</span>
        <a v-for="p in view.pages" :key="p.url" :href="p.url" target="_blank" rel="noopener noreferrer" :title="p.url"><SiteIcon :host="siteOf(p.url)" /><span>{{ p.title }}</span></a>
      </div>
    </details>
  </div>
</template>
