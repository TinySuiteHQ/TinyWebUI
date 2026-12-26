<script setup lang="ts">
/**
 * Beside an assistant thread, as a messenger's contact info shows it: what
 * the conversation holds, newest first, in three tabs. Media is every picture
 * sent or made, as a grid; Files every document sent and file made; Links
 * every web address either side wrote. Pictures and files open in the app's
 * viewer, a step from the rest of their tab. It sits to the right of the
 * thread, which narrows for it; on a phone it is the whole screen.
 */
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue';
import { useConfig } from '../../stores/config.ts';
import { imageSource, questionSeqs, type Item } from '../../model/turn_model.ts';
import { useChat } from '../../stores/chat.ts';
import { useUi } from '../../stores/ui.ts';
import { useViewer, isPictureMime, outputUrl, type ViewItem } from '../../stores/viewer.ts';
import { fileKind } from '../../core/file_kind.ts';
import { formatSize } from '../../../../shared/output_note.ts';
import { threadContents } from './thread_contents.ts';
import Icon from '../../ui/Icon.vue';
import { showStoredItem, showThreadItem } from './thread_navigation.ts';
import { dayKey, dayLabel } from '../../core/when.ts';
import SiteIcon from '../../ui/SiteIcon.vue';

type Tab = 'media' | 'files' | 'links';
const TABS: { id: Tab, label: string }[] = [{ id: 'media', label: 'Media' }, { id: 'files', label: 'Files' }, { id: 'links', label: 'Links' }];

const chat = useChat();
const stored = shallowRef<Item[]>();
const historyError = ref('');
watch(() => [chat.chatId, chat.busy, chat.historyPage?.hasEarlier, chat.historyPage?.hasLater] as const,
  async ([id, busy, earlier, later], _, cleanup) => {
    if (!id || (!earlier && !later)) { stored.value = undefined; return; }
    if (busy) return;
    const ctrl = new AbortController();
    cleanup(() => ctrl.abort());
    historyError.value = '';
    try {
      const items = await chat.storedItems(id, ctrl.signal);
      if (!ctrl.signal.aborted) stored.value = items;
    } catch {
      if (!ctrl.signal.aborted) historyError.value = 'Could not load earlier messages.';
    }
  }, { immediate: true });
const thread = computed(() => stored.value ?? chat.model.items);
const sequence = computed(() => questionSeqs({ items: thread.value }));

const config = useConfig();
const ui = useUi();
const viewer = useViewer();
const tab = ref<Tab>('media');
const query = ref('');
function match(text: string) { return text.toLocaleLowerCase().includes(query.value.trim().toLocaleLowerCase()); }
const first = ref<HTMLButtonElement[]>([]);

// Another thread is another conversation: its contents are not these.
watch(() => chat.chatId, () => { ui.threadInfo = false; });
watch(stored, () => { if (!counts.value[tab.value]) tab.value = TABS.find((t) => counts.value[t.id])?.id ?? 'media'; });
onMounted(() => {
  // Opens on the first tab with something in it, so the first look is never an empty page when there is something to show.
  tab.value = TABS.find((t) => counts.value[t.id])?.id ?? 'media';
  nextTick(() => first.value.find((b) => b.getAttribute('aria-selected') === 'true')?.focus());
});

const contents = computed(() => threadContents(thread.value, config.cfg?.progressUpdates === true));
const links = computed(() => contents.value.links);
type Shown = { key: string, source: string, at: number | null, name: string, thumb: string, meta: string, icon: string, view: ViewItem };
const entries = computed(() => contents.value.attachments.map(({ key, source, at, ...attachment }): Shown => {
  if (attachment.kind === 'image') {
    const { image } = attachment;
    const name = image.filename || 'Image';
    const src = imageSource(image, chat.chatId);
    return { key, source, at, name, thumb: src, meta: 'Sent by you', icon: 'image', view: { kind: 'image', name, src } };
  }
  if (attachment.kind === 'document') {
    const { document } = attachment;
    const name = document.filename;
    return { key, source, at, name, thumb: '', meta: `Sent by you · ${document.char_len.toLocaleString('en-US')} characters`,
      icon: fileKind(name).icon, view: { kind: 'document', name, id: document.id } };
  }
  const { output } = attachment;
  const name = output.filename;
  const picture = isPictureMime(output.mime);
  return { key, source, at, name, thumb: picture ? outputUrl(output.id) : '', meta: `Made in this chat · ${formatSize(output.size)}`,
    icon: fileKind(name, output.mime).icon, view: { kind: 'output', name, id: output.id, mime: output.mime } };
}));
const media = computed(() => entries.value.filter((entry) => entry.thumb));
const files = computed(() => entries.value.filter((entry) => !entry.thumb));

const shownMedia = computed(() => media.value.filter((item) => match(item.name)));
const shownFiles = computed(() => files.value.filter((item) => match(item.name)));
const shownLinks = computed(() => links.value.filter((link) => match(link.title + ' ' + link.host)));
const shownCount = computed(() => tab.value === 'media' ? shownMedia.value.length : tab.value === 'files' ? shownFiles.value.length : shownLinks.value.length);
function groupLabel<T extends { at: number | null }>(items: T[], index: number) {
  const at = items[index]?.at ?? null;
  const before = items[index - 1]?.at ?? null;
  if (index && (at == null ? before == null : before != null && dayKey(at) === dayKey(before))) return '';
  return at == null ? 'Date unavailable' : dayLabel(at);
}
function close() {
  ui.threadInfo = false;
  nextTick(() => document.getElementById('threadMediaBtn')?.focus());
}
async function jump(source: string) {
  const seq = sequence.value.get(source);
  const answer = thread.value.find((item) => item.id === source)?.kind === 'turn';
  ui.threadInfo = false;
  await nextTick();
  if (!(seq != null ? await showStoredItem(seq, answer) : await showThreadItem(source))) document.getElementById('threadMediaBtn')?.focus();
}
const counts = computed<Record<Tab, number>>(() => ({ media: media.value.length, files: files.value.length, links: links.value.length }));
const EMPTY: Record<Tab, string> = {
  media: 'Pictures you send or it makes show here.',
  files: 'Documents you send and files it makes show here.',
  links: 'Web addresses either of you writes show here.'
};

function open(list: Shown[], at: number) { viewer.show(list.map((x) => x.view), at); }
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && !viewer.current) { e.stopPropagation(); close(); }
}
</script>

<template>
  <aside id="threadMedia" aria-label="Media, files and links" @keydown="onKey">
    <div class="thread-media-head">
      <h2>Media, files and links</h2>
      <button type="button" class="icon-btn" title="Close" aria-label="Close" @click="close"><Icon name="x" /></button>
    </div>
    <p v-if="historyError" role="status">{{ historyError }}</p>
    <div class="side-tabs thread-media-tabs" role="tablist" aria-label="Show">
      <button v-for="t in TABS" :key="t.id" ref="first" class="side-tab" type="button" role="tab" :class="{ on: tab === t.id }"
              :aria-selected="tab === t.id" @click="tab = t.id">
        {{ t.label }}<span v-if="counts[t.id]" class="thread-media-count">{{ counts[t.id] }}</span>
      </button>
    </div>
    <input v-model="query" type="search" class="thread-media-filter" aria-label="Filter shared content" placeholder="Filter shared content">
    <div class="thread-media-body" role="tabpanel">
      <p v-if="!counts[tab]" class="thread-media-empty">{{ EMPTY[tab] }}</p>
      <p v-else-if="!shownCount" class="thread-media-empty">No matches.</p>
      <div v-else-if="tab === 'media'" class="thread-media-grid">
        <template v-for="(m, i) in shownMedia" :key="m.key">
          <h3 v-if="groupLabel(shownMedia, i)" class="thread-media-day">{{ groupLabel(shownMedia, i) }}</h3>
          <div class="thread-media-entry">
            <button type="button" class="thread-media-tile" :title="`${m.name} · ${m.meta}`"
                    :aria-label="m.name" @click="open(shownMedia, i)">
              <img :src="m.thumb" alt="" loading="lazy">
            </button>
            <span class="thread-media-meta">{{ m.meta }}</span>
            <button type="button" class="thread-media-source" @click="jump(m.source)">Show in conversation</button>
          </div>
        </template>
      </div>
      <ul v-else-if="tab === 'files'" class="thread-media-list">
        <li v-for="(f, i) in shownFiles" :key="f.key">
          <h3 v-if="groupLabel(shownFiles, i)" class="thread-media-day">{{ groupLabel(shownFiles, i) }}</h3>
          <button type="button" class="thread-media-row" :title="f.name" @click="open(shownFiles, i)">
            <span class="thread-media-icon"><Icon :name="f.icon" /></span>
            <span class="thread-media-text"><span class="thread-media-name">{{ f.name }}</span><span class="thread-media-meta">{{ f.meta }}</span></span>
          </button>
          <button type="button" class="thread-media-source" @click="jump(f.source)">Show in conversation</button>
        </li>
      </ul>
      <ul v-else class="thread-media-list">
        <li v-for="(l, i) in shownLinks" :key="l.url">
          <h3 v-if="groupLabel(shownLinks, i)" class="thread-media-day">{{ groupLabel(shownLinks, i) }}</h3>
          <a class="thread-media-row" :href="l.url" target="_blank" rel="noopener noreferrer" :title="l.url">
            <span class="thread-media-icon"><SiteIcon :host="l.host" /></span>
            <span class="thread-media-text"><span class="thread-media-name">{{ l.title }}</span>
              <span class="thread-media-meta">{{ l.host }} · {{ l.mine ? 'from you' : 'from the assistant' }}</span></span>
          </a>
          <button type="button" class="thread-media-source" @click="jump(l.source)">Show in conversation</button>
        </li>
      </ul>
    </div>
  </aside>
</template>
