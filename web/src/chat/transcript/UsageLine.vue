<script setup lang="ts">
/** One round's usage, or a turn's total: tokens in and out, and what the cache did. */
import { computed, ref } from 'vue';
import Icon from '../../ui/Icon.vue';
import Modal from '../../ui/Modal.vue';
import { tally, hasImageUsage, imageInput, imageOutput, inputTokens, outputTokens, unsplitTokens, type RawUsage } from '../../../../shared/usage.ts';

const props = defineProps<{ raws: RawUsage[], summary?: boolean }>();
const fmt = (n: number | null) => n == null ? '—' : n.toLocaleString('en-US');

const open = ref(false);
const usage = computed(() => tally(props.raws));
const images = computed(() => props.raws.filter(u => u.imageRequest));
const chat = computed(() => images.value.length ? tally(props.raws.filter(u => !u.imageRequest)) : usage.value);
const extra = computed(() => images.value.reduce((sum, u) => sum + unsplitTokens(u), 0));
const total = computed(() => usage.value.in + usage.value.out + extra.value);
function sum(raws: RawUsage[], read: (u: RawUsage) => number | null) {
  const values = raws.map(read).filter(v => v != null);
  return values.length ? values.reduce((a, b) => a + b, 0) : null;
}
const imageCount = computed(() => images.value.filter(hasImageUsage).length);
const imageTotal = computed(() => {
  const tokens = tally(images.value);
  return tokens.in + tokens.out + extra.value;
});
const pictureIn = computed(() => sum(props.raws, imageInput));
const pictureOut = computed(() => sum(props.raws, imageOutput));
const compact = (n: number) => n.toLocaleString('en-US', { notation: 'compact', maximumSignificantDigits: 3 });
const cacheRate = computed(() => {
  const u = chat.value;
  if (!u.reported) return '—';
  if (!u.in) return compact(u.cached);
  return `${Math.round(u.cached / u.in * 100)}%`;
});
const cached = computed(() => {
  const u = chat.value;
  if (!u.cached) return u.reported ? 'No cache hit' : 'Not reported';
  return fmt(u.cached) + (u.in ? ` (${cacheRate.value})` : '');
});

const text = computed(() => {
  const u = usage.value;
  if (images.value.length) return imageCount.value ? 'Image request · ' + fmt(total.value) + ' tokens' : 'Image request · tokens not reported';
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
    {{ compact(usage.in) }} in · {{ compact(usage.out) }} out<template v-if="extra"> · {{ compact(extra) }} unsplit</template> · {{ cacheRate }} cached
  </button>
  <Teleport v-if="open" to="body">
    <Modal class="usage-dialog" title="Token usage" labelledby="turn-usage-title" icon="statistics" @close="open = false">
      <div class="modal-body usage-details">
        <dl class="kv">
          <dt>Total tokens</dt><dd><strong>{{ fmt(total) }}</strong></dd>
          <dt>Input</dt><dd>{{ fmt(usage.in) }}</dd>
          <dt>Output</dt><dd>{{ fmt(usage.out) }}</dd>
          <template v-if="extra"><dt>Unsplit tokens</dt><dd>{{ fmt(extra) }}</dd></template>
          <dt>{{ images.length ? 'Cached chat input' : 'Cached input' }}</dt><dd>{{ cached }}</dd>
          <template v-if="usage.written"><dt>Cache writes</dt><dd>{{ fmt(usage.written) }}</dd></template>
          <template v-if="usage.discount"><dt>Cache savings</dt><dd>{{ usage.discount.toFixed(4) }}</dd></template>
          <dt>{{ images.length ? 'Chat rounds' : 'Rounds' }}</dt><dd>{{ chat.raw.length }}</dd>
          <template v-if="usage.providers.length"><dt>Provider</dt><dd>{{ usage.providers.join(' + ') }}</dd></template>
        </dl>
        <template v-if="images.length || pictureIn || pictureOut">
          <h3>Images</h3>
          <p class="page-note">Image requests include text and pictures. Their tokens are already in the total above.</p>
          <dl class="kv">
            <template v-if="images.length">
              <dt>Image requests</dt><dd>{{ fmt(images.length) }}</dd>
              <dt>Image request tokens</dt><dd>{{ imageCount ? fmt(imageTotal) : '—' }}</dd>
              <dt>Request input</dt><dd>{{ fmt(sum(images, inputTokens)) }}</dd>
              <dt>Request output</dt><dd>{{ fmt(sum(images, outputTokens)) }}</dd>
              <dt v-if="imageCount < images.length">Reporting tokens</dt><dd v-if="imageCount < images.length">{{ imageCount }} of {{ images.length }}</dd>
            </template>
            <template v-if="pictureIn"><dt>Image input tokens</dt><dd>{{ fmt(pictureIn) }}</dd></template>
            <template v-if="pictureOut"><dt>Image output tokens</dt><dd>{{ fmt(pictureOut) }}</dd></template>
          </dl>
        </template>
        <details><summary>Raw usage</summary><pre>{{ raw }}</pre></details>
      </div>
    </Modal>
  </Teleport>
</template>
