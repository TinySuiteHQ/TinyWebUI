<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { api } from '../../core/api.ts';
import { PANEL } from '../../stores/panels.ts';
import { usePanel } from '../usePanel.ts';
import { USAGE_GROUPS, type AttributionTotal, type DayUsage, type UsageReply, type UsageStatistics, type UsageReport, type UsageGroup, type UsageBreakdown } from '../../../../shared/api.ts';

const fmt = (n: number | null | undefined) => (n == null ? '—' : Math.round(n).toLocaleString());
const pct = (share: number | null | undefined) => (share == null ? '—' : `${(share * 100).toFixed(1)}%`);
/** Money as people read it: cents once it is a dollar or more, two significant digits below that. */
function money(v: number | null | undefined) {
  if (v == null) return '—';
  if (v === 0) return '$0';
  const a = Math.abs(v);
  if (a >= 1) return `$${v.toFixed(2)}`;
  return `$${v.toFixed(Math.min(8, Math.max(2, 1 - Math.floor(Math.log10(a)))))}`;
}


const days = ref<DayUsage[]>([]);
const stats = ref<UsageStatistics | null>(null);
const report = ref<UsageReport>();
const error = ref('');
const loading = ref(false);
const period = ref('Last 30 days');
const periods = ['Today', 'Yesterday', 'Last 7 days', 'Last 30 days', 'This month', 'Previous month', 'All time', 'Custom'];
const start = ref('');
const moreFilters = ref(false);
const activeExtras = computed(() => Object.entries(filters.value).filter(([key, value]) => key !== 'activity' && (key === 'provider' ? value !== '*' : Boolean(value))).length);
const end = ref('');
const filters = ref({ activity: '', conversation: '', assistant: '', model: '', provider: '*', request: '' });
const filterHistory: { period: string; start: string; end: string; filters: typeof filters.value }[] = [];
const canGoBack = ref(false);
const group = ref<UsageGroup>('conversation');
const page = ref(0);
const metric = ref<'cost' | 'tokens' | 'requests'>('tokens');
const sort = ref<'requests' | 'input' | 'output' | 'cost'>('requests');
const ascending = ref(false);
const findConversation = ref('');
const cache = computed<Partial<UsageStatistics['cache']>>(() => stats.value?.cache || {});
let request = 0;
const groupNames: Record<UsageGroup, string> = {
  conversation: 'Conversation', assistant: 'Assistant', activity: 'Activity', model: 'Model', provider: 'Provider', request: 'Request type', date: 'Date'
};

function localKey(date: Date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

function localDate(key: string) {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(year, month - 1, day);
}

function range() {
  const now = new Date();
  const day = (delta: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + delta);
  const month = (delta: number) => new Date(now.getFullYear(), now.getMonth() + delta, 1);
  switch (period.value) {
    case 'Today': return [day(0), day(1)];
    case 'Yesterday': return [day(-1), day(0)];
    case 'Last 7 days': return [day(-6), day(1)];
    case 'Last 30 days': return [day(-29), day(1)];
    case 'This month': return [month(0), month(1)];
    case 'Previous month': return [month(-1), month(0)];
    case 'Custom': {
      const last = localDate(end.value);
      last.setDate(last.getDate() + 1);
      return [localDate(start.value), last];
    }
    default: return [];
  }
}

const conversations = computed(() => {
  const term = findConversation.value.trim().toLocaleLowerCase();
  return report.value?.choices.conversation.filter((item) => item.key === filters.value.conversation || item.label.toLocaleLowerCase().includes(term)).slice(0, 100) ?? [];
});

const bars = computed(() => {
  const rows = report.value?.timeline ?? [];
  const dated = rows.filter((row) => row.key !== 'unknown');
  const first = dated.at(0)?.key;
  const last = dated.at(-1)?.key;
  const span = first && last ? (localDate(last).getTime() - localDate(first).getTime()) / 86400000 : 0;
  const buckets = new Map<string, { first: string; last: string; amount: number; priced: number }>();
  for (const row of rows) {
    const date = localDate(row.key);
    if (row.key !== 'unknown' && span > 120) date.setDate(1);
    else if (row.key !== 'unknown' && span > 35) date.setDate(date.getDate() - (date.getDay() + 6) % 7);
    const key = row.key === 'unknown' ? row.key : localKey(date);
    const bucket = buckets.get(key) ?? { first: row.key, last: row.key, amount: 0, priced: 0 };
    bucket.last = row.key;
    bucket.amount += metric.value === 'tokens' ? row.input + row.output + (row.unsplit ?? 0) : metric.value === 'cost' ? row.cost ?? 0 : row.requests;
    bucket.priced += row.priced;
    buckets.set(key, bucket);
  }
  return [...buckets.entries()].map(([key, bucket]) => ({ key, ...bucket }));
});
const maximum = computed(() => Math.max(1e-12, ...bars.value.map((bar) => bar.amount)));

function remember() {
  filterHistory.push({ period: period.value, start: start.value, end: end.value, filters: { ...filters.value } });
  canGoBack.value = true;
}
function back() {
  const previous = filterHistory.pop();
  if (!previous) return;
  period.value = previous.period;
  start.value = previous.start;
  end.value = previous.end;
  filters.value = previous.filters;
  canGoBack.value = Boolean(filterHistory.length);
}
function dates(first: string, last: string) {
  remember();
  period.value = 'Custom';
  start.value = first;
  end.value = last;
}
function selectRow(row: UsageBreakdown) {
  if (group.value === 'date') {
    if (row.key !== 'unknown') dates(row.key, row.key);
    return;
  }
  if (group.value === 'assistant' && row.key === '') {
    remember();
    filters.value.activity = 'chat';
    filters.value.assistant = '';
    return;
  }
  remember();
  filters.value[group.value] = row.key;
}
function reset() {
  period.value = 'Last 30 days';
  start.value = '';
  end.value = '';
  filters.value = { activity: '', conversation: '', assistant: '', model: '', provider: '*', request: '' };
  findConversation.value = '';
  filterHistory.length = 0;
  canGoBack.value = false;
}
function sortBy(key: typeof sort.value) {
  ascending.value = sort.value === key && !ascending.value;
  sort.value = key;
}

async function load() {
  const mine = ++request;
  const bounds = range();
  if (period.value === 'Custom' && (!start.value || !end.value || start.value > end.value)) {
    loading.value = false;
    error.value = 'Choose a start and end date in order.';
    return;
  }
  loading.value = true;
  error.value = '';
  const params = new URLSearchParams({ report: '1', group: group.value, sort: sort.value,
    order: ascending.value ? 'asc' : 'desc', page: String(page.value), zone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  for (const [field, value] of Object.entries(filters.value)) {
    if (field === 'provider' ? value !== '*' : Boolean(value)) params.set(field, value);
  }
  if (bounds[0] && bounds[1]) {
    params.set('start', String(bounds[0].getTime()));
    params.set('end', String(bounds[1].getTime()));
  }
  try {
    const data = await api.get<UsageReply>('/api/usage?' + params);
    if (mine !== request) return;
    report.value = data.report;
    days.value = data.days;
    stats.value = data.statistics;
  } catch (err) {
    if (mine === request) error.value = 'Could not load usage. ' + (err instanceof Error ? err.message : '');
  } finally {
    if (mine === request) loading.value = false;
  }
}

const { isOpen } = usePanel(PANEL.STATISTICS, { onOpen: load });
watch([period, start, end, filters, group, sort, ascending], () => {
  if (page.value) page.value = 0;
  else if (isOpen.value) void load();
}, { deep: true });
watch(page, () => { if (isOpen.value) void load(); });
const tools = computed(() => stats.value?.tools || []);
const maxCalls = computed(() => Math.max(1, ...tools.value.map((t) => t.calls)));

const rates = computed(() => (cache.value.rates || []).map((r) => `${r.model}${r.provider ? ` @ ${r.provider}` : ''}: `
  + `${money(r.full * 1e6)}/M full, ${money(r.cache * 1e6)}/M cached`).join('\n'));
/** Averages with a value; the coverage note says why the others are missing. */
const averages = computed(() => {
  const s = stats.value;
  if (!s?.rounds) return [];
  const c = cache.value;
  return [
    { label: 'Cost per request', value: s.averageRoundCost == null ? null : money(s.averageRoundCost), hint: '' },
    { label: 'Cost per answer', value: s.averageAnswerCost == null ? null : money(s.averageAnswerCost), hint: 'All model requests of the answer, tool rounds included.' },
    { label: 'Tokens per answer', value: s.averageAnswerTokens == null ? null : fmt(s.averageAnswerTokens), hint: 'Chat rounds and reported image requests for the answer.' },
    { label: 'Requests per answer', value: s.averageRoundsPerAnswer == null ? null : s.averageRoundsPerAnswer.toFixed(1), hint: '' },
    { label: 'Saved by cache', value: c.saved == null ? null : `${money(c.saved)}${c.savedShare == null ? '' : ` (${pct(c.savedShare)})`}`,
      hint: 'Against what these requests would have cost with no cache. Where the provider does not report it, it is worked out from the input cost it charged at different cache ratios.' + (rates.value ? `\n\n${rates.value}` : '') }
  ].filter((a) => a.value != null);
});

/* ---------- diagnostics ---------- */

// Ordered like the server's MISS: the first is the one that is ours to fix.
const MISS_LABELS = [
  ['prefix', 'Prefix changed', 'Something already sent was altered; worth investigating.'],
  ['switch', 'Provider switched', 'A different upstream served it, with its own cache.'],
  ['expired', 'Expired', 'More than 5 minutes idle since the previous request.'],
  ['stub', 'Result stubbed', 'A large tool result switched to its stub after its turn, as planned.'],
  ['provider', 'Provider-side', 'Same prefix, same upstream, in time, and it still missed.']
] as const;
const judged = computed(() => (stats.value?.rounds ? cache.value.judged || 0 : 0));
const misses = computed<Record<string, number>>(() => cache.value.misses || {});
const missTotal = computed(() => Object.values(misses.value).reduce((n, v) => n + v, 0));

const CATEGORY_LABELS: Record<string, string> = {
  operator: 'Operator / system prompt', harness: 'TinyWebUI harness', mcp_instructions: 'MCP guidance', checkpoint: 'Conversation summary',
  tool_schemas: 'Tool schemas', user_messages: 'User messages (including document notes)',
  assistant_history: 'Assistant history', tool_history: 'Tool-call history', tool_results: 'Tool results',
  reasoning_history: 'Reasoning resent on wire', image_allowance: 'Image allowance', attachments_other: 'Other attachments',
  system_other: 'Other system content', reasoning: 'Reasoning / thinking', tool_generation: 'Tool-call generation',
  intermediate_text: 'Intermediate assistant text', final_text: 'Final visible answer', provider_delta: 'Other / provider delta'
};
const label = (c: string) => CATEGORY_LABELS[c] || c;

const attribution = computed(() => {
  const all = days.value.flatMap((d) => d.models);
  const snapshots = all.map((m) => m.attribution).filter((a): a is AttributionTotal => Boolean(a));
  const requests = snapshots.reduce((n, s) => n + s.requests, 0);
  const totalRequests = all.reduce((n, m) => n + (m.requests || 0), 0);
  const sides = (['input', 'output'] as const).map((side) => {
    const buckets = new Map<string, { category: string, source: string, tokens: number }>();
    let total = 0;
    let reported = 0;
    for (const s of snapshots) {
      total += s[side].total; reported += s[side].reported;
      for (const b of s[side].buckets) {
        const key = JSON.stringify([b.category, b.source]);
        const item = buckets.get(key) || { category: b.category, source: b.source, tokens: 0 };
        item.tokens += b.tokens;
        buckets.set(key, item);
      }
    }
    const list = [...buckets.values()].sort((a, b) => b.tokens - a.tokens);
    const complete = reported === requests;
    // A signed provider delta is shown as is, never scaled away: negative
    // means the estimates exceed the provider's own total.
    const negative = list.some((b) => b.tokens < 0);
    const max = Math.max(1, ...list.map((b) => b.tokens));
    return { side, list, total, reported, complete, negative, max, cached: side === 'input' ? snapshots.reduce((n, s) => n + s.cached, 0) : 0 };
  });
  const overhead = new Map<string, number>();
  for (const s of snapshots) for (const b of s.input.buckets) {
    if (!b.capability) continue;
    const key = `${b.capability} · ${label(b.category)}`;
    overhead.set(key, (overhead.get(key) || 0) + b.tokens);
  }
  return { requests, totalRequests, sides, overhead: [...overhead.entries()].sort((a, b) => b[1] - a[1]) };
});


</script>

<template>
  <section id="statistics" :class="{ open: isOpen }" aria-label="Usage">
    <div class="panel-head"><h2>Usage</h2></div>
    <div class="page-body">
      <div class="page-toolbar usage-filters">
        <label>Period<select v-model="period"><option v-for="name in periods" :key="name">{{ name }}</option></select></label>
        <template v-if="period === 'Custom'">
          <label>From<input v-model="start" type="date"></label>
          <label>Through<input v-model="end" type="date"></label>
        </template>
        <label>Activity<select id="usageActivity" v-model="filters.activity"><option value="">All activity</option><option value="chat">Ordinary chats</option><option value="assistant">Assistants</option></select></label>
        <button type="button" :aria-expanded="moreFilters" aria-controls="usageSecondaryFilters" @click="moreFilters = !moreFilters">Filters{{ activeExtras ? ' (' + activeExtras + ')' : '' }}</button>
        <div v-show="moreFilters" id="usageSecondaryFilters" class="usage-secondary-filters">
        <label>Model<select v-model="filters.model"><option value="">All models</option><option v-for="item in report?.choices.model" :key="item.key" :value="item.key">{{ item.label }}</option></select></label>
        <label>Provider<select v-model="filters.provider"><option value="*">All providers</option><option v-for="item in report?.choices.provider" :key="item.key" :value="item.key">{{ item.label }}</option></select></label>
        <label>Request type<select v-model="filters.request"><option value="">All requests</option><option value="reply">Conversation replies</option><option value="title">Titles</option><option value="generate_image">Image generation</option><option value="edit_image">Image edits</option><option value="checkpoint">Conversation summaries</option></select></label>
        <label>Assistant<select v-model="filters.assistant"><option value="">All assistants</option><option v-for="item in report?.choices.assistant" :key="item.key" :value="item.key">{{ item.label }}</option></select></label>
        <label>Find conversation<input v-model="findConversation" type="search" placeholder="Search titles"></label>
        <label>Conversation<select v-model="filters.conversation"><option value="">All conversations</option><option v-for="item in conversations" :key="item.key" :value="item.key">{{ item.label }}</option></select></label>
        </div>
        <button type="button" @click="reset">Reset</button><button v-if="canGoBack" type="button" @click="back">Back to previous filters</button>
      </div>
      <p v-if="error" class="page-error" role="alert">{{ error }}</p>
      <p v-else-if="loading" class="page-note" role="status">Loading usage&hellip;</p>
      <p v-else-if="report && !report.total.requests" class="page-empty">No usage matches these filters.</p>
      <template v-else-if="report">
        <div class="kpis">
          <div class="kpi"><div class="kpi-label">Reported cost</div><div class="kpi-value">{{ money(report.total.cost) }}</div><div v-if="report.total.priced < report.total.requests" class="kpi-sub">{{ fmt(report.total.priced) }} of {{ fmt(report.total.requests) }} priced</div></div>
          <div class="kpi"><div class="kpi-label">Requests</div><div class="kpi-value">{{ fmt(report.total.requests) }}</div></div>
          <div class="kpi"><div class="kpi-label">Input tokens</div><div class="kpi-value">{{ fmt(report.total.input) }}</div><div class="kpi-sub">{{ fmt(report.total.cached) }} cached</div></div>
          <div class="kpi"><div class="kpi-label">Output tokens</div><div class="kpi-value">{{ fmt(report.total.output) }}</div></div>
        </div>
        <p v-if="report.total.unsplit" class="page-note">The chart includes {{ fmt(report.total.unsplit) }} more tokens reported without an input or output split.</p>
        <p class="page-note">Based on retained conversations and provider reports. A dash means cost was unavailable.</p>
        <section class="page-section">
          <div class="page-section-h"><h3>Usage over time</h3><label>Metric <select v-model="metric"><option value="tokens">Tokens</option><option value="cost">Cost</option><option value="requests">Requests</option></select></label></div>
          <div class="usage-bars">
            <button v-for="bar in bars" :key="bar.key" type="button" class="usage-bar-row clickable" :disabled="bar.key === 'unknown'" @click="dates(bar.first, bar.last)">
              <span class="usage-bar-label">{{ bar.key === 'unknown' ? 'Unknown date' : bar.key }}</span>
              <span class="usage-bar-track"><span class="usage-bar-fill" :style="{ width: (bar.amount / maximum * 100) + '%', background: 'var(--chart-1)' }" /></span>
              <span class="usage-bar-count">{{ metric === 'cost' ? money(bar.priced ? bar.amount : null) : fmt(bar.amount) }}</span>
            </button>
          </div>
        </section>

        <section class="page-section">
          <div class="page-section-h"><h3>Breakdown</h3><label>Group by <select v-model="group"><option v-for="key in USAGE_GROUPS" :key="key" :value="key">{{ groupNames[key] }}</option></select></label></div>
          <div class="table-scroll">
            <table class="data-table">
              <thead><tr><th>{{ groupNames[group] }}</th>
                <th v-for="key in (['requests', 'input', 'output', 'cost'] as const)" :key="key" class="num" :aria-sort="sort === key ? (ascending ? 'ascending' : 'descending') : undefined"><button type="button" @click="sortBy(key)">{{ key === 'cost' ? 'Cost' : key === 'input' ? 'Input' : key === 'output' ? 'Output' : 'Requests' }}</button></th>
              </tr></thead>
              <tbody><tr v-for="row in report.breakdown" :key="row.key">
                <td><button type="button" class="crumb usage-title" :disabled="group === 'date' && row.key === 'unknown'" @click="selectRow(row)">{{ row.label }}</button>
                  <span v-if="group === 'conversation' && row.activity === 'assistant'" class="chip assistant-tag">Assistant</span>
                </td>
                <td class="num">{{ fmt(row.requests) }}</td><td class="num">{{ fmt(row.input) }}</td><td class="num">{{ fmt(row.output) }}</td>
                <td class="num" :title="row.priced < row.requests ? row.priced + ' of ' + row.requests + ' priced' : undefined">{{ money(row.cost) }}{{ row.priced && row.priced < row.requests ? '*' : '' }}</td>
              </tr></tbody>
            </table>
          </div>
          <div v-if="report.breakdownCount > 25" class="page-toolbar">
            <button type="button" :disabled="!page" @click="page--">Previous</button>
            <span>{{ page * 25 + 1 }}–{{ Math.min((page + 1) * 25, report.breakdownCount) }} of {{ report.breakdownCount }}</span>
            <button type="button" :disabled="(page + 1) * 25 >= report.breakdownCount" @click="page++">Next</button>
          </div>
        </section>
        <section v-if="report.images || report.total.imageInput != null || report.total.imageOutput != null" class="page-section image-usage">
          <h3>Images</h3>
          <p class="page-note">Image requests include text and pictures. Image-only counts are shown when the provider reports them.</p>
          <dl class="kv">
            <template v-if="report.images">
              <dt>Image request tokens</dt><dd>{{ report.images.reported ? fmt(report.images.input + report.images.output + (report.images.unsplit ?? 0)) : '—' }}</dd>
              <dt>Image request input</dt><dd>{{ report.images.hasInput ? fmt(report.images.input) : '—' }}</dd>
              <dt>Image request output</dt><dd>{{ report.images.hasOutput ? fmt(report.images.output) : '—' }}</dd>
              <template v-if="report.images.unsplit"><dt>Unsplit tokens</dt><dd>{{ fmt(report.images.unsplit) }}</dd></template>
            </template>
            <template v-if="report.total.imageInput != null"><dt>Image input tokens</dt><dd>{{ fmt(report.total.imageInput) }}</dd></template>
            <template v-if="report.total.imageOutput != null"><dt>Image output tokens</dt><dd>{{ fmt(report.total.imageOutput) }}</dd></template>
          </dl>
          <template v-if="report.images">
          <p>{{ fmt(report.images.reported) }} of {{ fmt(report.images.requests) }} requests reported tokens · {{ fmt(report.images.failed) }} failed · {{ fmt(report.images.canceled) }} canceled</p>
          <p>{{ money(report.images.cost) }} reported · {{ fmt(report.images.priced) }} of {{ fmt(report.images.requests) }} priced</p>
          </template>
        </section>
        <details v-if="report.background.requests" class="page-section page-details">
          <summary><h3>Background requests</h3></summary>
          <p>{{ fmt(report.background.requests) }} requests for titles and conversation summaries · {{ money(report.background.cost) }} reported</p>
        </details>
      <details v-if="stats?.rounds" class="page-section page-details">
        <summary><h3>Tool calls</h3></summary>
        <p v-if="!tools.length" class="page-note">No tool calls recorded yet.</p>
        <table v-else class="data-table">
          <thead><tr><th>Tool</th><th class="bar-col" aria-hidden="true" /><th class="num">Calls</th></tr></thead>
          <tbody>
            <tr v-for="t in tools" :key="t.name">
              <td class="name">{{ t.name }}</td>
              <td class="bar-col"><span class="inline-bar" :style="{ width: `${(t.calls / maxCalls) * 100}%` }" /></td>
              <td class="num">{{ fmt(t.calls) }}</td>
            </tr>
          </tbody>
        </table>
      </details>

      <details v-if="averages.length || cache.hitShare != null" class="page-section page-details">
        <summary><h3>Efficiency</h3></summary>
        <p v-if="cache.hitShare != null" class="page-note">Cache hit rate {{ pct(cache.hitShare) }} where reported.</p>
        <dl class="kv">
          <template v-for="a in averages" :key="a.label">
            <dt :title="a.hint || undefined">{{ a.label }}</dt><dd>{{ a.value }}</dd>
          </template>
        </dl>
      </details>

      <details v-if="days.length" class="page-section page-details">
        <summary><h3>Token breakdown</h3><span class="meta">{{ period }}</span></summary>
        <p class="page-note">
          {{ attribution.requests
            ? `${fmt(attribution.requests)} of ${fmt(attribution.totalRequests)} requests have saved attribution. Provider totals are authoritative; ~ marks character-based estimates. Cache reads are a subset of input and cannot be assigned to components.`
            : 'No saved token attribution in this range. New requests record it; older prompts are not reconstructed.' }}
        </p>
        <template v-if="attribution.requests">
          <div v-for="s in attribution.sides" :key="s.side" class="composition">
            <h4>{{ s.side === 'input' ? 'Input' : 'Output' }} <span class="meta">{{ fmt(s.total) }} tokens over {{ fmt(s.reported) }}/{{ fmt(attribution.requests) }} requests{{ s.side === 'input' && s.cached ? `, ${fmt(s.cached)} cached` : '' }}</span></h4>
            <table class="data-table">
              <tbody>
                <tr v-for="(b, i) in s.list" :key="i">
                  <td>{{ label(b.category) }}</td>
                  <td class="bar-col"><span v-if="b.tokens > 0" class="inline-bar" :style="{ width: `${(b.tokens / s.max) * 100}%` }" /></td>
                  <td class="num">{{ b.source === 'provider' ? '' : '~' }}{{ fmt(b.tokens) }}</td>
                  <td class="num share">{{ s.complete && s.total > 0 ? pct(b.tokens / s.total) : '—' }}</td>
                </tr>
              </tbody>
            </table>
            <p v-if="s.negative" class="page-note">Estimates exceed provider totals in some categories. The signed delta shows the difference; components have not been rescaled.</p>
          </div>
          <div v-if="attribution.overhead.length" class="composition">
            <h4>Tool and MCP overhead <span class="meta">estimated, by server</span></h4>
            <table class="data-table">
              <tbody><tr v-for="[name, count] in attribution.overhead" :key="name"><td>{{ name }}</td><td class="num">~{{ fmt(count) }}</td></tr></tbody>
            </table>
          </div>
        </template>
      </details>

      <details v-if="stats?.rounds" class="page-section page-details">
        <summary><h3>Cache misses</h3><span class="meta">{{ judged ? `${fmt(missTotal)} of ${fmt(judged)} comparable requests` : 'nothing to compare yet' }}</span></summary>
        <p v-if="!judged" class="page-note">A chat needs two rounds from a provider that reports cache figures.</p>
        <table v-else class="data-table">
          <thead><tr><th>Reason</th><th>What it means</th><th class="num">Misses</th></tr></thead>
          <tbody>
            <tr v-for="[key, text, hint] in MISS_LABELS" :key="key" :class="{ quiet: !misses[key] }">
              <td class="nowrap">{{ text }}</td><td class="muted">{{ hint }}</td><td class="num">{{ fmt(misses[key] || 0) }}</td>
            </tr>
          </tbody>
        </table>
      </details>
      </template>
    </div>
  </section>
</template>

<style scoped>
.usage-title { text-align: left; overflow-wrap: anywhere; max-width: 100%; }
.data-table td:first-child { min-width: 10rem; }
.assistant-tag { display: inline-block; margin-inline-start: .4rem; white-space: nowrap; }
</style>
