<script setup lang="ts">
/**
 * Beside an assistant thread, as a messenger's contact info shows it: what
 * the conversation holds, newest first, in three tabs. Media is every picture
 * sent or made, as a grid; Files every document sent and file made; Links
 * every web address either side wrote. Pictures and files open in the app's
 * viewer, a step from the rest of their tab. It sits to the right of the
 * thread, which narrows for it; on a phone it is the whole screen.
 */
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { useAttachments } from '../../stores/attachments.ts';
import { useChat } from '../../stores/chat.ts';
import { useUi } from '../../stores/ui.ts';
import { useViewer, isPictureMime, outputUrl, type ViewItem } from '../../stores/viewer.ts';
import { fileKind } from '../../core/file_kind.ts';
import { formatSize } from '../../../../shared/output_note.ts';
import type { Img } from '../../model/turn_model.ts';
import Icon from '../../ui/Icon.vue';
import SiteIcon from '../../ui/SiteIcon.vue';

type Tab = 'media' | 'files' | 'links';
const TABS: { id: Tab, label: string }[] = [{ id: 'media', label: 'Media' }, { id: 'files', label: 'Files' }, { id: 'links', label: 'Links' }];

const chat = useChat();
const attachments = useAttachments();
const ui = useUi();
const viewer = useViewer();
const tab = ref<Tab>('media');
const first = ref<HTMLButtonElement[]>([]);

// Another thread is another conversation: its contents are not these.
watch(() => chat.chatId, () => { ui.threadInfo = false; });
onMounted(() => {
  // Opens on the first tab with something in it, so the first look is never an empty page when there is something to show.
  tab.value = TABS.find((t) => counts.value[t.id])?.id ?? 'media';
  nextTick(() => first.value.find((b) => b.getAttribute('aria-selected') === 'true')?.focus());
});

/** Every file the model made in the thread, oldest first, each once. */
const made = computed(() => {
  const seen = new Set<string>();
  const out: { id: string, filename: string, mime: string, size: number }[] = [];
  for (const item of chat.model.items) {
    if (item.kind !== 'turn') continue;
    for (const o of item.outputs) if (!seen.has(o.id)) { seen.add(o.id); out.push(o); }
  }
  return out;
});

const imageSrc = (img: Img) => `data:${img.mime};base64,${img.data ?? img.dataBase64 ?? ''}`;

type Shown = { key: string, name: string, thumb: string, meta: string, icon: string, view: ViewItem };
const media = computed<Shown[]>(() => [
  ...attachments.chatImages.map((img, i): Shown => {
    const name = img.filename || 'Image';
    return { key: `i${i}`, name, thumb: imageSrc(img), meta: 'Sent by you', icon: 'image', view: { kind: 'image', name, src: imageSrc(img) } };
  }),
  ...made.value.filter((o) => isPictureMime(o.mime)).map((o): Shown => ({
    key: `o${o.id}`, name: o.filename, thumb: outputUrl(o.id), meta: formatSize(o.size), icon: 'image', view: { kind: 'output', name: o.filename, id: o.id, mime: o.mime }
  }))
].reverse());

const files = computed<Shown[]>(() => [
  ...attachments.chatDocuments.map((d): Shown => ({
    key: `d${d.id}`, name: d.filename, thumb: '', meta: `Sent by you · ${d.char_len.toLocaleString('en-US')} characters`,
    icon: fileKind(d.filename).icon, view: { kind: 'document', name: d.filename, id: d.id }
  })),
  ...made.value.filter((o) => !isPictureMime(o.mime)).map((o): Shown => ({
    key: `o${o.id}`, name: o.filename, thumb: '', meta: `Made in this chat · ${formatSize(o.size)}`,
    icon: fileKind(o.filename, o.mime).icon, view: { kind: 'output', name: o.filename, id: o.id, mime: o.mime }
  }))
].reverse());

// A markdown link keeps the words it was written with; a bare address is its own title.
const MD_LINK = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)/g;
const BARE = /https?:\/\/[^\s<>()[\]"'`]+/g;
const hostOf = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };
const links = computed(() => {
  const found = new Map<string, { url: string, title: string, host: string, mine: boolean }>();
  const take = (text: string, mine: boolean) => {
    for (const [, title, url] of text.matchAll(MD_LINK)) found.set(url, { url, title, host: hostOf(url), mine });
    for (const [raw] of text.replace(MD_LINK, ' ').matchAll(BARE)) {
      const url = raw.replace(/[.,;:!?]+$/, '');
      if (!found.has(url)) found.set(url, { url, title: url.replace(/^https?:\/\/(www\.)?/, ''), host: hostOf(url), mine });
    }
  };
  for (const item of chat.model.items) {
    if (item.kind === 'user') take(item.text, true);
    else if (item.kind === 'turn' && item.answer) take(item.answer, false);
  }
  // Newest first, as the other tabs: a link written again counts where it was last written.
  return [...found.values()].filter((l) => l.host).reverse();
});

const counts = computed<Record<Tab, number>>(() => ({ media: media.value.length, files: files.value.length, links: links.value.length }));
const EMPTY: Record<Tab, string> = {
  media: 'Pictures you send or it makes show here.',
  files: 'Documents you send and files it makes show here.',
  links: 'Web addresses either of you writes show here.'
};

function open(list: Shown[], at: number) { viewer.show(list.map((x) => x.view), at); }
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && !viewer.current) { e.stopPropagation(); ui.threadInfo = false; }
}
</script>

<template>
  <aside id="threadMedia" aria-label="Media, files and links" @keydown="onKey">
    <div class="thread-media-head">
      <h2>Media, files and links</h2>
      <button type="button" class="icon-btn" title="Close" aria-label="Close" @click="ui.threadInfo = false"><Icon name="x" /></button>
    </div>
    <div class="side-tabs thread-media-tabs" role="tablist" aria-label="Show">
      <button v-for="t in TABS" :key="t.id" ref="first" class="side-tab" type="button" role="tab" :class="{ on: tab === t.id }"
              :aria-selected="tab === t.id" @click="tab = t.id">
        {{ t.label }}<span v-if="counts[t.id]" class="thread-media-count">{{ counts[t.id] }}</span>
      </button>
    </div>
    <div class="thread-media-body" role="tabpanel">
      <p v-if="!counts[tab]" class="thread-media-empty">{{ EMPTY[tab] }}</p>
      <div v-else-if="tab === 'media'" class="thread-media-grid">
        <button v-for="(m, i) in media" :key="m.key" type="button" class="thread-media-tile" :title="`${m.name} · ${m.meta}`"
                :aria-label="m.name" @click="open(media, i)">
          <img :src="m.thumb" alt="" loading="lazy">
        </button>
      </div>
      <ul v-else-if="tab === 'files'" class="thread-media-list">
        <li v-for="(f, i) in files" :key="f.key">
          <button type="button" class="thread-media-row" :title="f.name" @click="open(files, i)">
            <span class="thread-media-icon"><Icon :name="f.icon" /></span>
            <span class="thread-media-text"><span class="thread-media-name">{{ f.name }}</span><span class="thread-media-meta">{{ f.meta }}</span></span>
          </button>
        </li>
      </ul>
      <ul v-else class="thread-media-list">
        <li v-for="l in links" :key="l.url">
          <a class="thread-media-row" :href="l.url" target="_blank" rel="noopener noreferrer" :title="l.url">
            <span class="thread-media-icon"><SiteIcon :host="l.host" /></span>
            <span class="thread-media-text"><span class="thread-media-name">{{ l.title }}</span>
              <span class="thread-media-meta">{{ l.host }} · {{ l.mine ? 'from you' : 'from the assistant' }}</span></span>
          </a>
        </li>
      </ul>
    </div>
  </aside>
</template>
