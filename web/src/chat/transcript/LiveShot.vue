<script setup lang="ts">
/**
 * The page the browser is on, in an ordinary chat: the newest picture the
 * browser sent (TinySearch's browser_screenshots), the site, and what it is
 * doing there. Only while the turn runs: once it is done, the activity and
 * the citations say where it went, as BrowserCard's folded line does in the
 * assistant chat. A click opens the picture in the viewer.
 */
import { computed } from 'vue';
import type { Turn } from '../../model/turn_model.ts';
import { browserView, hostOf } from '../../model/browser_view.ts';
import { useViewer } from '../../stores/viewer.ts';

const props = defineProps<{ turn: Turn }>();
const view = computed(() => browserView(props.turn));
const page = computed(() => view.value.steps.findLast((s) => s.url) ?? null);
const doing = computed(() => {
  const s = view.value.steps.findLast((x) => x.running) ?? view.value.steps.at(-1);
  return s ? `${s.text}${s.running ? '…' : ''}` : '';
});
const site = computed(() => (page.value?.url ? hostOf(page.value.url) : 'Browser'));
const viewer = useViewer();
const open = () => {
  if (props.turn.shot) viewer.show([{ kind: 'image', name: page.value?.title || site.value, src: props.turn.shot.src }]);
};
</script>

<template>
  <button v-if="turn.shot" type="button" class="live-shot" :title="page?.url ?? undefined"
          :aria-label="`The page the browser is on: ${site}. Open the picture.`" @click="open">
    <img class="browser-shot" :src="turn.shot.src" alt="">
    <span class="live-shot-caption" aria-live="polite">
      <span class="browser-addr">{{ site }}</span><span v-if="doing" class="live-shot-doing">· {{ doing }}</span>
    </span>
  </button>
</template>
