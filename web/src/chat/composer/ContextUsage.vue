<script setup lang="ts">
/**
 * The context ring's menu: how much of the model's window the chat's next
 * request takes, part by part (the conversation, tool output, the system
 * prompt, each server's tool definitions), and what is left. Every figure is
 * the server's estimate (chat/context.ts); when the window is unknown it says
 * so once, and the parts still add up to the total.
 */
import { computed, onMounted } from 'vue';
import { useContextMeter } from '../../stores/context.ts';
import { tokenCount } from './context_words.ts';
import type { ContextPart, ContextPartKind } from '../../../../shared/api.ts';

const meter = useContextMeter();
// Opened, it is read again: a folder's prompt or a setting may have changed since.
onMounted(() => meter.load());
const r = computed(() => meter.report);

const NAMES: Record<ContextPartKind, string> = {
  messages: 'Messages',
  results: 'Tool results',
  summary: 'Summary of older messages',
  system: 'System prompt',
  tools: 'Built-in tools'
};
// A server's name as its config key gives it ("browser"), in sentence case.
const nameOf = (p: ContextPart) => (p.kind === 'tools' && p.server ? `${p.server[0]!.toUpperCase()}${p.server.slice(1)} tools` : NAMES[p.kind]);

/** The parts in the fixed chart order, so a part keeps its colour while the menu is open. */
const rows = computed(() => (r.value?.parts ?? []).map((p, i) => ({ ...p, name: nameOf(p), colour: `var(--chart-${(i % 8) + 1})` })));
/** What the reply may take, kept out of what is free (the model's max output). */
const reply = computed(() => (r.value?.window && r.value.replyReserved ? Math.min(r.value.replyReserved, Math.max(0, r.value.window - r.value.used)) : 0));
const free = computed(() => (r.value?.remaining == null ? null : Math.max(0, r.value.remaining)));
const conversation = computed(() => (r.value?.parts ?? []).filter((p) => p.kind === 'messages' || p.kind === 'results').reduce((n, p) => n + p.tokens, 0));

const pct = (n: number) => (r.value?.window ? `${((n / r.value.window) * 100).toFixed(1)}%` : '');
const width = (n: number) => `${r.value?.window ? (n / r.value.window) * 100 : r.value?.used ? (n / r.value.used) * 100 : 0}%`;
const usedPct = computed(() => (r.value?.window ? `${Math.min(100, Math.round((r.value.used / r.value.window) * 100))}% used` : ''));
</script>

<template>
  <div class="ctx" aria-label="Context">
    <div v-if="!r" class="pop-note">Loading…</div>
    <template v-else>
      <div class="ctx-head">
        <span class="ctx-title">Context</span>
        <span class="ctx-total">{{ tokenCount(r.used) }}{{ r.window ? ` / ${tokenCount(r.window)}` : '' }}</span>
      </div>
      <!-- Without a window the head already says the total; there is no share to add. -->
      <div v-if="r.window" class="ctx-sum">
        <span>{{ usedPct }}</span>
        <span v-if="free != null">{{ tokenCount(free) }} free</span>
      </div>
      <div class="ctx-bar" aria-hidden="true">
        <span v-for="p in rows" :key="`${p.kind}-${p.server}`" :style="{ width: width(p.tokens), background: p.colour }" />
        <span v-if="reply" class="ctx-reply" :style="{ width: width(reply) }" />
      </div>
      <table class="ctx-parts">
        <tbody>
          <tr v-for="p in rows" :key="`${p.kind}-${p.server}`">
            <th scope="row"><span class="ctx-swatch" :style="{ background: p.colour }" />{{ p.name }}</th>
            <td>{{ tokenCount(p.tokens) }}</td>
            <td v-if="r.window">{{ pct(p.tokens) }}</td>
          </tr>
          <tr v-if="reply" class="ctx-muted">
            <th scope="row"><span class="ctx-swatch ctx-reply" />Kept for the reply</th>
            <td>{{ tokenCount(reply) }}</td>
            <td>{{ pct(reply) }}</td>
          </tr>
          <tr v-if="free != null" class="ctx-muted">
            <th scope="row"><span class="ctx-swatch ctx-free" />Free space</th>
            <td>{{ tokenCount(free) }}</td>
            <td>{{ pct(free) }}</td>
          </tr>
        </tbody>
      </table>
      <p class="ctx-note">
        <template v-if="!r.window">The endpoint does not say how large this model's window is. Set Context window on the model in Settings to see how full it is.</template>
        <template v-else-if="r.windowFrom === 'setting'">Window from the model's settings.</template>
        <template v-else>Window as the endpoint reports it.</template>
        <template v-if="r.capacityWarning">{{ r.capacityWarning }}</template>
        {{ r.calibrated ? 'The total follows the provider\'s count for the last reply; the split between parts is approximate.' : 'Sizes are estimates, at about four characters a token.' }}
        <template v-if="r.historyLimit && conversation >= r.historyLimit / 2">
          Nearing {{ tokenCount(r.historyLimit) }} of conversation, older tool output is compacted, then the oldest messages stop being sent.
        </template>
      </p>
    </template>
  </div>
</template>
