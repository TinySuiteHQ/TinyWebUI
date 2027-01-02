import type { DocumentUploadReply } from '../../../shared/api.ts';
/**
 * Attachments: files picked, dropped or pasted are only staged in the page --
 * nothing is uploaded, extracted or written to the store until the message is
 * actually sent. Removing one before then just drops it from the list.
 * Two lanes: the composer's, and the question being edited in place, so a
 * file added to one never rides along with the other.
 */
import { defineStore } from 'pinia';
import { computed, reactive, ref, shallowRef } from 'vue';
import { api } from '../core/api.ts';
import { newId } from '../core/id.ts';
import { blobToBase64, prepareImage, type PreparedImage } from '../core/image_prep.ts';
import { FEATURE } from '../../../shared/features.ts';
import { MAX_IMAGE_BYTES, megabytes } from '../../../shared/images.ts';
import { useChatTools } from './tools.ts';
import { useSession } from './session.ts';
import type { Doc, Img } from '../model/turn_model.ts';

/** Which box a file is staged for: the composer, or the question being edited. */
export type Lane = 'compose' | 'edit';

export type Staged = {
  key: string,
  file?: File,
  /** A document uploaded in an earlier chat, copied into this one on send. */
  existing?: Doc,
  isImage?: boolean,
  referenceOnly?: boolean,
  normalized?: { mime: string, data: string } | null,
  error?: string | null,
  ready?: Promise<void>
};

// Some browsers report an empty type for HEIC/AVIF, so a name-based fallback
// keeps those on the image path instead of the text-extraction one.
const IMAGE_EXT = /\.(heic|heif|avif|jpe?g|png|webp|gif)$/i;
const isImageFile = (file: File) => file.type.startsWith('image/') || (!file.type && IMAGE_EXT.test(file.name));

// Mirrors what server/files/documents.ts can extract. The server stays
// authoritative; this only flags an obviously unusable file on its chip and
// blocks sending, instead of finding out after the message went.
const DOC_EXT = new Set([
  '.pdf', '.docx',
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.log',
  '.js', '.ts', '.jsx', '.tsx', '.py', '.rb', '.go', '.rs', '.java', '.c', '.cpp', '.h',
  '.css', '.html', '.xml', '.yaml', '.yml', '.sh', '.sql'
]);
/** For the document picker's `accept`, so it offers what can be read and nothing else. */
export const DOC_ACCEPT = [...DOC_EXT].join(',');

function unsupportedReason(file: File): string | null {
  const i = file.name.lastIndexOf('.');
  const ext = i === -1 ? '' : file.name.slice(i).toLowerCase();
  if (ext === '' || DOC_EXT.has(ext)) return null;
  if (ext === '.doc') return 'legacy .doc is not supported -- save it as .docx or .pdf';
  return `unsupported file type "${ext}"`;
}

/**
 * An image ready to send. The browser prepares it (the right way up, scaled,
 * no camera metadata); what it cannot decode (HEIC outside Safari) the server
 * converts first, and its JPEG is then prepared the same way.
 */
async function readyImage(file: File): Promise<PreparedImage> {
  const here = await prepareImage(file);
  if (here) return here;
  if (file.size > MAX_IMAGE_BYTES) {
    throw new Error(`${file.name} is ${megabytes(file.size)}, and this browser cannot open it to make it smaller; try it from Safari, or as a JPEG`);
  }
  const converted = await api.post<PreparedImage>('/api/images/normalize', { mime: file.type, dataBase64: await blobToBase64(file) });
  const bytes = Uint8Array.from(atob(converted.data), (c) => c.charCodeAt(0));
  return (await prepareImage(new Blob([bytes], { type: converted.mime }))) ?? converted;
}

export const stagedName = (a: Staged) => a.existing?.filename ?? a.file?.name ?? '';

const PASTED_NAME = 'Pasted text';
// A paste this long (or this many lines) becomes a .txt attachment instead of
// a wall of text in the box; the model reads it the same either way.
const PASTE_AS_FILE_CHARS = 2000;
const PASTE_AS_FILE_LINES = 40;
export const isLongPaste = (text: string) =>
  text.length >= PASTE_AS_FILE_CHARS || text.split('\n').length >= PASTE_AS_FILE_LINES;

export const useAttachments = defineStore('attachments', () => {
  function composeState() { return { pending: ref<Staged[]>([]), carried: { docs: [] as Doc[], images: [] as Img[] } }; }
  const byChat = new Map<string, ReturnType<typeof composeState>>();
  const active = shallowRef(composeState());
  const pending = computed(() => active.value.pending.value);

  function identify(id: string) { byChat.set(id, active.value); }

  function restore(id: string, entries: Staged[]) {
    const state = byChat.get(id);
    if (state) state.pending.value = [...entries, ...state.pending.value];
  }
  const editing = ref<Staged[]>([]);
  const lane = (l: Lane) => (l === 'edit' ? editing : active.value.pending);
  /** Every document ever attached to the open chat, for the artifacts rail. */
  const chatDocuments = ref<Doc[]>([]);
  /** Every image ever attached to the open chat, derived from its history. */
  const chatImages = ref<Img[]>([]);
  // Uploads that succeeded during a send that was then aborted because a
  // sibling failed. Already in the store, so the retry reuses them.


  /** Each composer has its own staged files and partial uploads. */
  function reset(docs: Doc[] = [], images: Img[] = [], id?: string) {
    active.value = (id && byChat.get(id)) || composeState();
    if (id) identify(id);
    editing.value = [];
    setChatFiles(docs, images);
  }

  /** What the chat holds, refreshed without touching what is staged. */
  function setChatFiles(docs: Doc[], images: Img[]) {
    chatDocuments.value = docs;
    chatImages.value = images;
  }

  const remove = (a: Staged, l: Lane = 'compose') => { lane(l).value = lane(l).value.filter((x) => x.key !== a.key); };
  /** Leaving an edit: whatever was staged for it goes. */
  const clearEdit = () => { editing.value = []; };

  /**
   * Queues a file client-side; no network yet. An image is prepared at once
   * (readyImage), so the composer and the optimistic transcript show the
   * bytes that will be sent, never a HEIC/AVIF the browser cannot render.
   * Returns an error to show, if the file cannot go.
   */
  function stage(file: File, l: Lane = 'compose', referenceOnly = false): string | null {
    const session = useSession();
    const image = isImageFile(file);
    // Dropped and pasted files arrive here too, not only through the + menu.
    if (!session.can(image ? FEATURE.IMAGES : FEATURE.ATTACHMENTS)) {
      return `attach "${file.name}": ${image ? 'images are' : 'attachments are'} turned off for your account`;
    }
    if (image && !session.modelAcceptsImages && !useChatTools().imageEditor) return `attach "${file.name}": the current model does not take images`;
    const entry = reactive<Staged>({ key: newId(), file });
    let problem: string | null = null;
    if (image) {
      entry.isImage = true;
      entry.referenceOnly = referenceOnly || !session.modelAcceptsImages;
      entry.ready = (async () => {
        try { entry.normalized = await readyImage(file); } catch (err) { entry.error = err.message; }
      })();
    } else {
      entry.error = unsupportedReason(file);
      if (entry.error) problem = `attach "${file.name}": ${entry.error}`;
    }
    lane(l).value.push(entry);
    return problem;
  }

  /** A long paste as a text file, named so a second one in the same box is told apart. */
  function pastedFile(text: string, l: Lane = 'compose'): File {
    const n = lane(l).value.filter((e) => e.file?.name.startsWith(PASTED_NAME)).length;
    return new File([text], `${PASTED_NAME}${n ? ` ${n + 1}` : ''}.txt`, { type: 'text/plain' });
  }

  /** Queues a document uploaded in an earlier chat; the server copies it in on send. */
  function stageExisting(doc: Doc, l: Lane = 'compose') {
    if (lane(l).value.some((e) => e.existing?.id === doc.id)) return;
    lane(l).value.push({ key: newId(), existing: doc });
  }

  /** Staged entries that cannot be sent, once in-flight image normalizing has settled. */
  async function invalid(l: Lane = 'compose'): Promise<Staged[]> {
    await Promise.all(lane(l).value.map((e) => e.ready));
    return lane(l).value.filter((e) => e.error);
  }

  /**
   * Uploads every staged file now that the message is being sent -- the first
   * point any of it is extracted or stored. If any upload fails, nothing is
   * sent: the failed files go back on the composer, flagged.
   *
   * Images have no text for read_document to look up later, so they ride
   * straight into the message as base64 instead of going through the
   * documents endpoint first.
   */
  async function commit(chatId: string, onError: (text: string) => void, l: Lane = 'compose', signal?: AbortSignal) {
    const state = active.value;
    const target = lane(l);
    const staged = target.value;
    target.value = [];
    // Only the composer carries uploads over a failed send; an edit that
    // fails is redone whole, from the files still staged on it.
    const compose = l === 'compose';
    const docs = compose ? [...state.carried.docs] : [];
    const images = compose ? [...state.carried.images] : [];
    if (compose) state.carried = { docs: [], images: [] };
    const failed: Staged[] = [];
    for (const entry of staged) {
      if (signal?.aborted) break;
      const name = stagedName(entry);
      try {
        if (entry.existing) {
          const data = await api.post<DocumentUploadReply>(`/api/chats/${chatId}/documents/attach`, { documentId: entry.existing.id }, { signal });
          docs.push(data.document);
          continue;
        }
        const file = entry.file as File; // every staged entry is a file or an existing document
        if (entry.isImage) {
          await entry.ready;
          if (!entry.normalized) throw new Error(entry.error || 'could not process that image');
          images.push({ ...(entry.referenceOnly && { referenceOnly: true }), filename: file.name, mime: entry.normalized.mime, dataBase64: entry.normalized.data });
          continue;
        }
        const dataBase64 = await blobToBase64(file);
        // The chat may not exist yet: the upload route creates it, as /api/chat would.
        const data = await api.post<DocumentUploadReply>(`/api/chats/${chatId}/documents`, { filename: file.name, mime: file.type, dataBase64 }, { signal });
        docs.push(data.document);
      } catch (err) {
        if (signal?.aborted) break;
        entry.error = err.message;
        failed.push(entry);
        onError(`attach "${name}": ${err.message}`);
      }
    }
    if (signal?.aborted) return { docs, images, failed: [] as Staged[] };
    if (failed.length) {
      if (compose) state.carried = { docs, images };
      if (compose || active.value === state) target.value = [...failed, ...target.value];
      return { docs: [] as Doc[], images: [] as Img[], failed };
    }
    // A file the chat already had comes back as its existing document.
    if (active.value === state) {
      chatDocuments.value.push(...docs.filter((d) => !chatDocuments.value.some((x) => x.id === d.id)));
      chatImages.value.push(...images.map((i) => ({ filename: i.filename, referenceOnly: i.referenceOnly, mime: i.mime, data: i.dataBase64 })));
    }
    return { docs, images, failed };
  }

  return { pending, identify, restore, editing, chatDocuments, chatImages, reset, setChatFiles, remove, clearEdit, stage, pastedFile, stageExisting, invalid, commit };
});
