<script setup lang="ts">
/**
 * Under a finished reply in a chat: the sites its search tools read and
 * found, folded into their icons and a count until opened, so the person can
 * check what the answer was built from. Opened, it shows what was read; what
 * searches only turned up (often a hundred links or more) stays folded under
 * its own count until asked for. Read from TinySearch's results in the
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
</script>

<template>
  <details v-if="turn.done && all.length" class="turn-citations">
    <summary>
      <span class="site-stack" aria-hidden="true"><SiteIcon v-for="h in faces" :key="h" :host="h" /></span>
      <span>{{ all.length }} {{ all.length === 1 ? 'source' : 'sources' }}</span>
    </summary>
    <template v-if="sources.read.length">
      <p v-if="sources.found.length" class="citation-group">Read</p>
      <ul>
        <li v-for="s in sources.read" :key="s.url">
          <a :href="s.url" target="_blank" rel="noopener noreferrer" :title="s.url">
            <SiteIcon :host="s.host" />
            <span class="citation-title">{{ s.title }}</span>
            <span class="citation-host">{{ s.host }}</span>
          </a>
        </li>
      </ul>
    </template>
    <details v-if="sources.found.length" class="citation-found">
      <summary>Found in search <span class="citation-count">{{ sources.found.length }}</span></summary>
      <ul>
        <li v-for="s in sources.found" :key="s.url">
          <a :href="s.url" target="_blank" rel="noopener noreferrer" :title="s.url">
            <SiteIcon :host="s.host" />
            <span class="citation-title">{{ s.title }}</span>
            <span class="citation-host">{{ s.host }}</span>
          </a>
        </li>
      </ul>
    </details>
  </details>
</template>
