<script setup lang="ts">
/**
 * A site's icon beside a link to it, as the search server sent it
 * (/api/favicons/<host>: never fetched from the site itself), or the site's
 * first letter when there is none.
 */
import { computed, ref, watch } from 'vue';

const props = defineProps<{ host: string }>();
const failed = ref(false);
watch(() => props.host, () => { failed.value = false; });
const letter = computed(() => (props.host.replace(/^www\./, '')[0] ?? '?').toUpperCase());
</script>

<template>
  <img v-if="host && !failed" class="site-icon" :src="`/api/favicons/${host}`" alt="" aria-hidden="true" loading="lazy" decoding="async" @error="failed = true">
  <span v-else class="site-icon site-initial" aria-hidden="true">{{ letter }}</span>
</template>
