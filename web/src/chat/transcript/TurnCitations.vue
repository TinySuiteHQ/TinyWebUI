<script setup lang="ts">
/**
 * Under a finished reply in a chat: the sites its search tools read and
 * found, folded into their icons and a count until opened, so the person can
 * check what the answer was built from. Read from TinySearch's results in the
 * turn's tool steps (sourcesOf), so a reopened chat shows the same.
 */
import { computed } from 'vue';
import type { Turn } from '../../model/turn_model.ts';
import { sourcesOf } from '../../model/sources.ts';
import SiteIcon from '../../ui/SiteIcon.vue';

const props = defineProps<{ turn: Turn }>();
const sources = computed(() => sourcesOf(props.turn));
const all = computed(() => [...sources.value.read, ...sources.value.found]);
// The first few sites, each once, for the folded line.
const faces = computed(() => [...new Set(all.value.map((s) => s.host).filter(Boolean))].slice(0, 4));
const both = computed(() => sources.value.read.length > 0 && sources.value.found.length > 0);
</script>

<template>
  <details v-if="turn.done && all.length" class="turn-citations">
    <summary>
      <span class="site-stack" aria-hidden="true"><SiteIcon v-for="h in faces" :key="h" :host="h" /></span>
      <span>{{ all.length }} {{ all.length === 1 ? 'source' : 'sources' }}</span>
    </summary>
    <template v-for="group in [{ label: 'Read', items: sources.read }, { label: 'Found in search', items: sources.found }]" :key="group.label">
      <p v-if="both && group.items.length" class="citation-group">{{ group.label }}</p>
      <ul v-if="group.items.length">
        <li v-for="s in group.items" :key="s.url">
          <a :href="s.url" target="_blank" rel="noopener noreferrer" :title="s.url">
            <SiteIcon :host="s.host" />
            <span class="citation-title">{{ s.title }}</span>
            <span class="citation-host">{{ s.host }}</span>
          </a>
        </li>
      </ul>
    </template>
  </details>
</template>
