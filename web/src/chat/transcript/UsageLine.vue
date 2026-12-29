<script setup lang="ts">
/** One round's usage, or a turn's total: tokens in and out, and what the cache did. */
import { computed, ref } from 'vue';
import Icon from '../../ui/Icon.vue';
import Modal from '../../ui/Modal.vue';
import { tally, type RawUsage } from '../../../../shared/usage.ts';

const props = defineProps<{ raws: RawUsage[], summary?: boolean }>();
const fmt = (n: number) => n.toLocaleString('en-US');

const open = ref(false);
const usage = computed(() => tally(props.raws));
const total = computed(() => usage.value.in + usage.value.out);
const compact = (n: number) => n.toLocaleString('en-US', { notation: 'compact', maximumSignificantDigits: 3 });
const cacheRate = computed(() => {
  const u = usage.value;
  if (!u.reported) return '—';
  if (!u.in) return compact(u.cached);
  return `${Math.round(u.cached / u.in * 100)}%`;
});
const cached = computed(() => {
  const u = usage.value;
  if (!u.cached) return u.reported ? 'No cache hit' : 'Not reported';
  return fmt(u.cached) + (u.in ? ` (${cacheRate.value})` : '');
});

const text = computed(() => {
  const u = usage.value;
  const bits: string[] = [];
  bits.push(`${fmt(u.in)} in`, `${fmt(u.out)} out`);
  if (u.cached) bits.push(`Cached input ${cached.value}`);
  if (u.written) bits.push(`${fmt(u.written)} written`);
  if (u.discount) bits.push(`cache saved ${u.discount.toFixed(4)}`);
  if (!u.cached && !u.written) bits.push(u.reported ? 'no cache hit' : 'cache not reported');
  // A round served by a different upstream has a cold cache through no fault
  // of the prefix, and this is the only place that shows.
  if (u.providers.length) bits.push(`via ${u.providers.join(' + ')}`);
  return bits.join(' · ');
});
// The raw usage objects, for when a provider reports something this does not read.
const raw = computed(() => JSON.stringify(props.raws, null, 2));
</script>

<template>
  <div v-if="!summary" class="usage" :title="raw">{{ text }}</div>
  <button v-else type="button" class="usage-summary" aria-haspopup="dialog" title="View token usage"
    :aria-label="`View token usage, ${fmt(usage.in)} in, ${fmt(usage.out)} out, cached input ${cached}`" @click="open = true">
    {{ compact(usage.in) }} in · {{ compact(usage.out) }} out · {{ cacheRate }} cached
  </button>
  <Teleport v-if="open" to="body">
    <Modal class="usage-dialog" title="Token usage" labelledby="turn-usage-title" icon="statistics" @close="open = false">
      <div class="modal-body usage-details">
        <dl class="kv">
          <dt>Total tokens</dt><dd><strong>{{ fmt(total) }}</strong></dd>
          <dt>Input</dt><dd>{{ fmt(usage.in) }}</dd>
          <dt>Output</dt><dd>{{ fmt(usage.out) }}</dd>
          <dt>Cached input</dt><dd>{{ cached }}</dd>
          <template v-if="usage.written"><dt>Cache writes</dt><dd>{{ fmt(usage.written) }}</dd></template>
          <template v-if="usage.discount"><dt>Cache savings</dt><dd>{{ usage.discount.toFixed(4) }}</dd></template>
          <dt>Rounds</dt><dd>{{ raws.length }}</dd>
          <template v-if="usage.providers.length"><dt>Provider</dt><dd>{{ usage.providers.join(' + ') }}</dd></template>
        </dl>
        <details><summary>Raw usage</summary><pre>{{ raw }}</pre></details>
      </div>
    </Modal>
  </Teleport>
</template>
