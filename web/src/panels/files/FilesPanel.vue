<script setup lang="ts">
import type { DocumentLibraryReply } from '../../../../shared/api.ts';
/**
 * Files: everything the person has attached, and every file the model made
 * for them (outputs), across every chat, in one list, newest first, with its
 * type in a column. Documents and images still come
 * from two places and are reused differently: a document is stored once with
 * its text and goes into another chat as is; an image lives on the message
 * that sent it, so reusing one stages its bytes again.
 * Read fresh on every open; nothing else reads this, so it stays local.
 */
import { computed, ref } from 'vue';
import { api } from '../../core/api.ts';
import { fileKind, IMAGE_KIND, type FileKind } from '../../core/file_kind.ts';
import { FEATURE } from '../../../../shared/features.ts';
import type { ImageSummary, ImagesReply, OutputSummary, OutputsReply } from '../../../../shared/api.ts';
import { useChatTools } from '../../stores/tools.ts';
import { useSession } from '../../stores/session.ts';
import { useChat } from '../../stores/chat.ts';
import { useAttachments } from '../../stores/attachments.ts';
import { usePanels, PANEL } from '../../stores/panels.ts';
import { useViewer, outputUrl } from '../../stores/viewer.ts';
import type { Doc } from '../../model/turn_model.ts';
import Icon from '../../ui/Icon.vue';
import { usePanel } from '../usePanel.ts';

type DocRow = Doc & { mime: string | null, created_at: number, chatId: string, chatTitle: string };
type Row = {
  key: string, name: string, kind: FileKind, chatId: string, chatTitle: string, created_at: number | null,
  open: () => void, use: () => void, useBlocked: string
};

const session = useSession();
const imageTools = useChatTools();
const chat = useChat();
const attachments = useAttachments();
const panels = usePanels();

const canDocs = computed(() => session.can(FEATURE.ATTACHMENTS));
const canImages = computed(() => session.can(FEATURE.IMAGES));
const docs = ref<DocRow[] | null>(null);
const images = ref<ImageSummary[] | null>(null);
const outputs = ref<OutputSummary[] | null>(null);
const error = ref('');
const filter = ref('');

async function load() {
  error.value = '';
  const [d, i, o] = await Promise.allSettled([
    canDocs.value ? api.get<DocumentLibraryReply>('/api/documents') : Promise.resolve({ documents: [] }),
    canImages.value ? api.get<ImagesReply>('/api/images') : Promise.resolve<ImagesReply>({ images: [] }),
    api.get<OutputsReply>('/api/outputs')
  ]);
  docs.value = d.status === 'fulfilled' ? d.value.documents : [];
  images.value = i.status === 'fulfilled' ? i.value.images : [];
  outputs.value = o.status === 'fulfilled' ? o.value.outputs : [];
  const failed = [d, i, o].find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) error.value = `Could not load everything: ${failed.reason?.message || failed.reason}`;
}
const { isOpen } = usePanel(PANEL.FILES, { onOpen: load });

const imageUrl = (i: ImageSummary) => `/api/images/${i.messageId}/${i.index}`;
// Images sent before names were kept go by the chat they were sent in.
const imageName = (i: ImageSummary) => i.filename || i.chatTitle;

const rows = computed<Row[] | null>(() => {
  if (docs.value === null || images.value === null || outputs.value === null) return null;
  const list: Row[] = [
    ...docs.value.map((d): Row => ({
      key: `d:${d.id}`, name: d.filename, kind: fileKind(d.filename, d.mime), chatId: d.chatId, chatTitle: d.chatTitle,
      created_at: d.created_at, open: () => openDoc(d), use: () => useDoc(d), useBlocked: ''
    })),
    ...images.value.map((i): Row => ({
      key: `i:${i.messageId}:${i.index}`, name: imageName(i), kind: IMAGE_KIND, chatId: i.chatId, chatTitle: i.chatTitle,
      created_at: i.created_at, open: () => openImage(i), use: () => useImage(i),
      useBlocked: (session.modelAcceptsImages || imageTools.imageEditor) ? '' : 'The current model does not take images'
    })),
    ...outputs.value.map((o): Row => {
      const picture = o.mime.startsWith('image/') && o.mime !== 'image/svg+xml';
      const blocked = picture ? (canImages.value && (session.modelAcceptsImages || imageTools.imageEditor) ? '' : 'The current model does not take images')
        : (canDocs.value ? '' : 'You cannot attach files');
      return {
        key: `o:${o.id}`, name: o.filename, kind: picture ? IMAGE_KIND : fileKind(o.filename, o.mime), chatId: o.chatId, chatTitle: o.chatTitle,
        created_at: o.created_at, open: () => openOutput(o), use: () => useOutput(o), useBlocked: blocked
      };
    })
  ];
  return list.sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
});

const q = computed(() => filter.value.trim().toLowerCase());
const shown = computed(() => (rows.value || []).filter((r) => !q.value
  || [r.name, r.chatTitle, r.kind.label].some((t) => t.toLowerCase().includes(q.value))));

const when = (ms: number | null) => (ms ? new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—');

// In the app's viewer, not a new tab.
const viewer = useViewer();
function openDoc(d: DocRow) { viewer.show([{ kind: 'document', name: d.filename, id: d.id }]); }
function openImage(i: ImageSummary) { viewer.show([{ kind: 'image', name: imageName(i), src: imageUrl(i) }]); }
function openOutput(o: OutputSummary) { viewer.show([{ kind: 'output', name: o.filename, id: o.id, mime: o.mime }]); }
async function goToChat(chatId: string) { if (await panels.closeAll()) chat.openChat(chatId); }
// The page's ×: back to where a chat starts, as New chat in the sidebar does.
async function toNewChat() { if (await panels.closeAll()) chat.newChat(); }

// Reusing puts the file on the composer of the chat that is open, the same
// as picking it there; nothing is sent until the message is.
async function useDoc(d: DocRow) {
  attachments.stageExisting(d);
  if (await panels.closeAll()) chat.focusTick++;
}
// A file the model made goes back in like one the person picked: staged as a
// document or an image, by its type.
async function useOutput(o: OutputSummary) {
  try {
    const origin = chat.navigationVersion;
    const blob = await api.blob(outputUrl(o.id, true));
    if (origin !== chat.navigationVersion || !isOpen.value) return;
    const problem = attachments.stage(new File([blob], o.filename, { type: o.mime }));
    if (problem) { error.value = problem; return; }
    if (await panels.closeAll()) chat.focusTick++;
  } catch (err) {
    error.value = `Could not use that file: ${err.message}`;
  }
}
async function useImage(i: ImageSummary) {
  try {
    const origin = chat.navigationVersion;
    const blob = await api.blob(imageUrl(i));
    if (origin !== chat.navigationVersion || !isOpen.value) return;
    const ext = i.mime.split('/')[1] || 'png';
    const problem = attachments.stage(new File([blob], i.filename || `image.${ext}`, { type: i.mime }));
    if (problem) { error.value = problem; return; }
    if (await panels.closeAll()) chat.focusTick++;
  } catch (err) {
    error.value = `Could not use that image: ${err.message}`;
  }
}
</script>

<template>
  <section id="files" :class="{ open: isOpen }" aria-label="Files">
    <div class="panel-head">
      <h2>Files</h2>
      <span v-if="rows" class="files-count">{{ rows.length }}</span>
      <button type="button" class="icon-btn panel-close" aria-label="Close Files" title="Close" @click="toNewChat"><Icon name="x" /></button>
    </div>
    <div class="files-content">
      <input v-model="filter" class="files-filter" type="search" autocomplete="off"
             placeholder="Filter by name, type or chat" aria-label="Filter files">
      <div v-if="error" class="pop-note pop-warn files-error">{{ error }}</div>

      <div v-if="rows === null" class="empty">Loading…</div>
      <div v-else-if="!shown.length" class="empty">{{ rows.length ? 'No file matches.' : 'No files yet. Attach one in a chat, or ask for one, and it shows up here.' }}</div>
      <table v-else class="data-table files-table">
        <thead>
          <tr>
            <th>Name</th>
            <th class="files-col-type">Type</th>
            <th class="files-col-chat">Chat</th>
            <th class="files-col-date num">Added</th>
            <th class="files-col-use"><span class="visually-hidden">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in shown" :key="r.key">
            <td class="files-col-name">
              <button type="button" class="files-main" :title="`Open ${r.name}`" @click="r.open()">
                <span class="files-icon" :data-kind="r.kind.icon"><Icon :name="r.kind.icon" /></span>
                <span class="files-text">
                  <span class="files-name">{{ r.name }}</span>
                  <!-- On a phone the other columns fold into this line. -->
                  <span class="files-meta">{{ r.kind.label }} · {{ when(r.created_at) }} · {{ r.chatTitle }}</span>
                </span>
              </button>
            </td>
            <td class="files-col-type muted nowrap">{{ r.kind.label }}</td>
            <td class="files-col-chat">
              <button type="button" class="files-chat-link" :title="`Go to ${r.chatTitle}`" @click="goToChat(r.chatId)">{{ r.chatTitle }}</button>
            </td>
            <td class="files-col-date num muted">{{ when(r.created_at) }}</td>
            <td class="files-col-use">
              <button type="button" class="icon-btn files-phone-chat" :aria-label="`Go to ${r.chatTitle}`" :title="`Go to ${r.chatTitle}`"
                      @click="goToChat(r.chatId)"><Icon name="chat" /></button>
              <!-- On a phone only the + shows, leaving the name the room; the words stay for screen readers. -->
              <button type="button" class="primary files-use" :disabled="!!r.useBlocked" :title="r.useBlocked || 'Put this file on the message you are writing'"
                      @click="r.use()"><Icon name="plus" /><span class="files-use-label">Use in chat</span></button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
