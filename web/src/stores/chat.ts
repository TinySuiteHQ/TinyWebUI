import type { ChatDetailReply, ChatHistoryPage, ChatQuestionsReply, ChatForkReply, ChatQueueReply } from '../../../shared/api.ts';
import { tally } from '../model/turn_model.ts';
/**
 * The chat on screen: its transcript model, the run streaming into it, and
 * what is typed, queued or held for it. What is typed belongs to its chat:
 * switching chats puts it aside and brings back the next one's (in memory, as
 * held follow-ups are, so a switch keeps it and a reload does not). A run is
 * the server's -- it outlives
 * this tab -- so the page only ever follows one: by sending, or by rejoining
 * a run already in flight from the top of its event buffer.
 */
import { defineStore } from 'pinia';
import { computed, reactive, ref, watch } from 'vue';
import { api, type ApiError } from '../core/api.ts';
import { events } from '../core/sse.ts';
import { newId } from '../core/id.ts';
import {
  createModel, applyEvent, replay, finishTurn, beginTurn, addUser, UPLOADING, addError as modelError, adoptSeqs, retryPayload,
  type Model, type StreamEvent, type StoredMessage, type Img, type QueueItem, type UserItem, type Turn
} from '../model/turn_model.ts';
import { ASSISTANT_KIND, type ReplyRef } from '../../../shared/assistant.ts';
import { EVENT } from '../../../shared/events.ts';
import { useSession } from './session.ts';
import { useChats } from './chats.ts';
import { useAttachments, stagedName } from './attachments.ts';
import { useUi } from './ui.ts';
import { useChatTools } from './tools.ts';
import type { ToolPrefs } from '../../../shared/tool_prefs.ts';

// 409 on a reply means another tab settled it first; its done event updates this one.
const unless409 = (err: ApiError) => { if (err.status !== 409) throw err; };

// How a stream read ended. `lost`: it stopped before its turn did -- a dropped
// connection, a proxy cutting it -- while the run goes on server-side.
type Outcome = { next: boolean, lost: boolean };
// Every finished turn ends its stream with one of these.
const ENDS_TURN = new Set<string>([EVENT.DONE, EVENT.ERROR]);

type Held = { id: string, content: string };

/**
 * A change to the history the person asked for, waiting on the dialog that
 * says what it will do. `itemId` is the transcript item it was asked on (the
 * question, or the answer's turn); `seq` is that question's stored seq.
 */
export type HistoryAction =
  | { kind: 'edit-question', itemId: string, seq: number, payload: Record<string, unknown> }
  | { kind: 'retry', itemId: string, seq: number, payload: Record<string, unknown> }
  | { kind: 'delete-question', itemId: string, seq: number }
  | { kind: 'delete-answer', itemId: string, seq: number }
  | { kind: 'edit-answer', itemId: string, seq: number, content: string }
  | { kind: 'fork', itemId: string, seq: number, at: 'question' | 'answer' };

export const useChat = defineStore('chat', () => {
  const model = ref<Model>(createModel());
  /** What the open chat is: null for an ordinary chat, 'assistant' for the person's assistant. */
  const kind = ref<string | null>(null);
  /** The open chat is a thread with an assistant: a messenger. */
  const messenger = computed(() => kind.value === ASSISTANT_KIND);
  /** Which assistant that thread is with. */
  const assistantId = ref<string | null>(null);
  /** The earlier message the one being written answers (the assistant chat). */
  const replyTo = ref<ReplyRef | null>(null);
  /** A turn is streaming into this view right now. */
  const busy = ref(false);
  /** The id of a chat being opened, while its history loads. */
  const loading = ref<string | null>(null);
  const draft = ref('');
  /** The folder a new chat was started in: it is filed there with its first message. */
  const draftFolder = ref<string | null>(null);
  /** Bumped to ask the composer for focus (after a turn, after New). */
  const focusTick = ref(0);
  // Follow-ups held in the browser per chat until their send is clicked. They
  // survive switching chats, not a reload.
  const held = reactive(new Map<string, Held[]>());
  // Unsent text of the chats not on screen, by chat id ('' for a new chat).
  // Read only on a switch, so it need not be reactive.
  const drafts = reactive(new Map<string, string>());
  function hasDraft(id: string) { return Boolean(drafts.get(id)?.trim()); }

  // The fetch reading a run's stream belongs to whichever view started it;
  // switching chats aborts it (the run goes on server-side).
  let viewCtrl: AbortController | null = null;
  // A slower earlier click must never replace the chat selected most recently.
  let loadCtrl: AbortController | null = null;
  const historyPage = ref<ChatHistoryPage>();
  const historyRefresh = ref(0);
  const historyCache = new Map<string, ChatDetailReply>();
  const latestLimit = 'limit=60';
  const chatPath = (id: string) => `/api/chats/${encodeURIComponent(id)}`;

  async function storedItems(id: string, signal?: AbortSignal) {
    const found = await api.get<ChatDetailReply>(chatPath(id) + '?images=references', { signal });
    const m = createModel({ id: found.id, title: found.title });
    replay(m, found.messages, found.documents);
    return m.items;
  }

  function showHistory(cursor?: { before: number } | { around: number } | { after: number }, signal?: AbortSignal) {
    const id = chatId.value;
    if (!id || busy.value || action.value || editing.value || actionPreview) return Promise.resolve(false);
    const query = cursor ? `${latestLimit}&${new URLSearchParams(Object.entries(cursor).map(([k, v]) => [k, String(v)]))}` : latestLimit;
    return openChat(id, { url: false, resume: true, query, browsing: true, signal });
  }

  async function ensureHistorySeq(seq: number, signal?: AbortSignal) {
    const page = historyPage.value;
    if (!page || (seq >= page.start && seq < page.end)) return true;
    return showHistory({ around: seq }, signal);
  }

  const chatId = computed(() => model.value.chat.id);
  const empty = computed(() => model.value.items.length === 0 && !loading.value);
  const heldHere = computed(() => (chatId.value && held.get(chatId.value)) || []);

  const addError = (text: string) => modelError(model.value, text);

  /* ---------- the address bar ---------- */

  // ?chat=<id> names the chat on screen, so a reload lands back in it -- and,
  // mid-turn, back in the run through the same rejoin a chat switch uses.
  function setUrl(id: string | null, mode: 'push' | 'replace') {
    const url = id ? `${location.pathname}?chat=${encodeURIComponent(id)}` : location.pathname;
    if (url === location.pathname + location.search) return;
    history[mode === 'push' ? 'pushState' : 'replaceState'](null, '', url);
  }

  /* ---------- following a run ---------- */

  /**
   * Folds a server event stream into `m`. Events are applied once per frame,
   * not per token: a fast stream would otherwise re-render the answer (and
   * re-parse its markdown) hundreds of times a second.
   * `next`: a queued follow-up started a new run; `lost`: see Outcome.
   */
  async function consume(res: Response, m: Model): Promise<Outcome> {
    m.nextRun = false;
    beginTurn(m);
    // Each event keeps its arrival time: a hidden tab applies them late, and
    // the activity's timings should say how long the work took, not when the
    // tab came back.
    const queue: [StreamEvent, number][] = [];
    let frame = 0;
    let timer = 0;
    let ended = false;
    let aborted = false;
    const flush = () => {
      frame = 0;
      timer = 0;
      for (const [ev, at] of queue.splice(0)) {
        applyEvent(m, ev, at);
        // Every stream opens with the chat's id, which the server owns: the
        // address takes it, and a chat new to the sidebar shows up there.
        if (ev.type === EVENT.CHAT && model.value === m) {
          setUrl(ev.id, 'replace');
          // The same event comes again when the model has named a new chat: the sidebar row follows it.
          const row = useChats().chats.find((c) => c.id === ev.id);
          if (row) row.title = ev.title; else useChats().load();
        }
      }
    };
    try {
      for await (const ev of events(res)) {
        queue.push([ev, Date.now()]);
        if (ENDS_TURN.has(ev.type)) ended = true;
        // Animation frames stop in a hidden tab; a timer still runs there
        // (throttled to about once a second, which is plenty for nobody looking).
        if (frame || timer) continue;
        if (document.hidden) timer = window.setTimeout(flush, 250);
        else frame = requestAnimationFrame(flush);
      }
    } catch (err) {
      // Aborted on purpose by a navigation away: the run goes on server-side,
      // and reopening the chat picks it back up.
      aborted = err instanceof Error && err.name === 'AbortError';
    } finally {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      flush();
      // Whatever prose is still standing was the answer; the work folds behind it.
      finishTurn(m);
    }
    return { next: m.nextRun, lost: !ended && !aborted };
  }

  /** Cancels whatever stream read the view on screen owns. */
  const uploading = ref(false);
  function leaveView() {
    uploading.value = false;
    viewCtrl?.abort();
    viewCtrl = null;
    busy.value = false;
  }

  function cancelLoad() {
    loadCtrl?.abort();
    loadCtrl = null;
    loading.value = null;
  }

  /**
   * After a stream ends: follow the run a follow-up started, pick a lost one
   * back up, or take back what never went.
   */
  async function afterRun(outcome: Outcome | undefined, id: string | null) {
    if (!id || chatId.value !== id) return;
    if (outcome?.next) return rejoin(id);
    if (outcome?.lost) return recover(id);
    historyCache.clear();
    await reclaimQueue();
    await syncSeqs(id);
    if (!busy.value && chatId.value === id && model.value.items.length > 180) {
      await openChat(id, { url: false, resume: true });
    }
    return undefined;
  }

  /**
   * A view drawn from a live stream knows no stored seqs, and editing,
   * deleting or forking needs them. Fetched once the turn is over (just the
   * seqs, not the transcript); a view that disagrees with the store on how
   * many questions there are is redrawn from it instead.
   */
  async function syncSeqs(id: string) {
    const m = model.value;
    if (busy.value || m.chat.id !== id) return;
    let seqs: number[];
    try { seqs = (await api.get<ChatQuestionsReply>(`/api/chats/${encodeURIComponent(id)}/questions`)).seqs || []; } catch { return; }
    if (busy.value || model.value !== m) return;
    if (!adoptSeqs(m, seqs.filter((seq) => seq >= (historyPage.value?.start ?? 0)))) await openChat(id, { url: false, resume: true });
  }

  let recoveries = 0;
  /**
   * Picks a run back up after its stream was lost. The view already holds part
   * of the turn, and the server can only replay a run from its start, so the
   * chat is reloaded whole: the settled part from the store, the rest from the
   * run (or, if it finished meanwhile, all of it from the store). Spaced out,
   * so a proxy that drops every stream at once is not hammered.
   */
  async function recover(id: string) {
    const wait = Math.min(1000 * 2 ** recoveries++, 15000);
    await new Promise((resolve) => setTimeout(resolve, wait));
    if (chatId.value !== id || busy.value || loading.value) return;
    await openChat(id, { url: false, resume: true });
  }

  /** Follows a turn already in flight, from the top of its event buffer. */
  async function rejoin(id: string) {
    const ctrl = new AbortController();
    viewCtrl = ctrl;
    busy.value = true;
    const m = model.value;
    let outcome: Outcome | undefined;
    try {
      const res = await fetch(`/api/chats/${encodeURIComponent(id)}/stream?from=0`, { signal: ctrl.signal });
      if (res.ok) outcome = await consume(res, m);
      if (outcome && !outcome.lost) recoveries = 0;
    } catch {
      // Navigating away aborts this on purpose; anything else means the
      // transcript is in the store and reopening picks it up.
    }
    // A later navigation already swapped in its own controller and reset
    // `busy` for its own view; stepping on either here would be wrong.
    if (viewCtrl === ctrl) {
      viewCtrl = null;
      busy.value = false;
      focusTick.value++;
      useChats().load();
      await afterRun(outcome, id);
    }
  }

  /* ---------- switching chats ---------- */

  function restoreDraft(id: string, text: string) {
    if (!text) return;
    if (chatId.value === id) draft.value = [text, draft.value].filter(Boolean).join('\n\n');
    else drafts.set(id, [text, drafts.get(id)].filter(Boolean).join('\n\n'));
  }

  /** Puts what is typed aside for the chat on screen and brings back `next`'s. */
  function swapDraft(next: string) {
    const here = chatId.value ?? '';
    if (here === next) return;
    if (draft.value.trim()) drafts.set(here, draft.value); else drafts.delete(here);
    draft.value = drafts.get(next) ?? '';
    drafts.delete(next);
  }

  const navigationVersion = ref(0);
  const transcriptTarget = ref<string | null>(null);
  function newChat({ url = true, folder = null as string | null } = {}) {
    cancelAction();
    navigationVersion.value++;
    cancelLoad();
    leaveView();
    swapDraft('');
    historyPage.value = undefined;
    historyCache.clear();
    model.value = createModel();
    kind.value = null;
    assistantId.value = null;
    replyTo.value = null;
    draftFolder.value = folder;
    useChatTools().open(null);
    editing.value = null;
    useAttachments().reset();
    // Starting fresh is a clear signal that browsing is done; a lingering
    // search would still sit over the sidebar, and on a phone the drawer over
    // the composer.
    useChats().clearSearch();
    useUi().closeDrawer();
    if (url) setUrl(null, 'push');
    focusTick.value++;
  }

  /**
   * `resume`: the same chat reloaded in place to pick its run back up, so what
   * the person is doing around it (a search, staged files, the drawer) stays.
   */
  async function openChat(id: string, { url = 'push' as 'push' | 'replace' | false, resume = false, query = latestLimit, browsing = false,
    signal = undefined as AbortSignal | undefined } = {}): Promise<boolean> {
    if (signal?.aborted) return false;
    if (!browsing) historyCache.clear();
    if (!resume) {
      cancelAction();
      navigationVersion.value++;
    }
    cancelLoad();
    const ctrl = new AbortController();
    const abort = () => ctrl.abort();
    signal?.addEventListener('abort', abort, { once: true });
    loadCtrl = ctrl;
    loading.value = id;
    let found;
    try {
      const key = `${id}?${query}`;
      const cached = browsing ? historyCache.get(key) : undefined;
      found = cached ?? await api.get<ChatDetailReply>(chatPath(id) + '?' + query, { signal: ctrl.signal });
      if (loadCtrl === ctrl && browsing && !found.running) {
        historyCache.delete(key);
        historyCache.set(key, found);
        if (historyCache.size > 3) {
          const first = historyCache.keys().next().value;
          if (first) historyCache.delete(first);
        }
      }
    } catch (err) {
      if (loadCtrl === ctrl) {
        loadCtrl = null;
        loading.value = null;
        if (err.name !== 'AbortError') {
          addError(`Could not open chat (${err.message})`);
          // A chat named in the address that no longer exists (or is not
          // yours) should not stay named there.
          if ((err as ApiError).status === 404) setUrl(chatId.value, 'replace');
        }
      }
      return false;
    } finally { signal?.removeEventListener('abort', abort); }
    if (loadCtrl !== ctrl) return false;
    loadCtrl = null;
    loading.value = null;
    leaveView();
    draftFolder.value = null;
    useChatTools().open(found.id);
    // Built outside reactivity, then swapped in whole: replaying a long chat
    // through a proxy would cost far more than the swap.
    if (!resume) swapDraft(found.id);
    const m = createModel({ id: found.id, title: found.title });
    // Mid-turn, the server hands back only the settled part of the transcript;
    // the rest arrives as events, exactly as it did for the tab that started it.
    replay(m, found.messages, found.documents);
    m.queue = found.queued || [];
    m.tasks = found.tasks || [];
    m.unreadThrough = found.unreadThrough ?? 0;
    m.firstUnreadSeq = typeof found.firstUnreadSeq === 'number' ? found.firstUnreadSeq : null;
    historyPage.value = found.page;
    model.value = m;
    if (!browsing) historyRefresh.value++;
    kind.value = found.kind ?? null;
    assistantId.value = found.assistantId ?? null;
    if (!resume) replyTo.value = null;
    editing.value = null;
    const images = (found.messages || [])
      .filter((msg: StoredMessage) => msg.role === 'user' && msg.images?.length)
      .flatMap((msg: StoredMessage) => msg.images ?? []);
    if (resume) useAttachments().setChatFiles(found.documents || [], images);
    else {
      useAttachments().reset(found.documents || [], images, found.id);
      useChats().clearSearch();
      useUi().closeDrawer();
    }
    if (url) setUrl(found.id, url);
    if (found.running && !found.page?.hasLater) rejoin(found.id);
    else if (!browsing) reclaimQueue();
    return true;
  }

  /* ---------- sending ---------- */

  async function send() {
    if (busy.value) {
      if (uploading.value) return stop();
      if (draft.value.trim()) return queueInput('steer');
      return stop();
    }
    if (historyPage.value?.hasLater) {
      const origin = chatId.value;
      if (!await showHistory() || busy.value || chatId.value !== origin) return;
    }
    const attachments = useAttachments();
    const text = draft.value.trim();
    const hasAttachments = attachments.pending.length > 0;
    if (!text && !hasAttachments) return undefined;
    // A message must never go out without an attachment the person thinks is
    // on it: the model would act on the text alone.
    const origin = model.value;
    const originalDraft = draft.value;
    const stagedBefore = [...attachments.pending];
    const invalid = hasAttachments ? await attachments.invalid() : [];
    if (model.value !== origin || busy.value || draft.value !== originalDraft
      || stagedBefore.length !== attachments.pending.length
      || stagedBefore.some((entry, index) => entry !== attachments.pending[index])) return;
    if (invalid.length) {
      addError(`remove ${invalid.map((a) => `"${stagedName(a)}"`).join(', ')} before sending`);
      return undefined;
    }
    draft.value = '';
    const m = model.value;
    // A question is going out: finished tasks are done with, as the server will agree.
    if (m.tasks) m.tasks = m.tasks.filter((t) => t.status !== 'completed');
    busy.value = true;
    const ctrl = new AbortController();
    viewCtrl = ctrl;
    // Assigned before any await, so the uploads and the /api/chat call that
    // follows land on the same not-yet-created chat.
    const folder = m.chat.id ? null : draftFolder.value;
    if (!m.chat.id) m.chat.id = newId();
    const id = m.chat.id;
    attachments.identify(id);
    // The question shows at once. A document is read on the server before it
    // can go with the message, which can take a while, so its chip says it is
    // still uploading until then, rather than nothing showing at all.
    const staged = [...attachments.pending];
    const message = text || (staged.some((s) => s.isImage) && !staged.some((s) => !s.isImage) ? '(attached image)' : '(attached document)');
    const reply = replyTo.value;
    replyTo.value = null;
    addUser(m, message, null,
      staged.filter((s) => !s.isImage).map((s) => ({ id: `${UPLOADING}${s.key}`, filename: stagedName(s), char_len: 0 })),
      staged.flatMap((s) => (s.isImage && s.normalized ? [{ filename: s.file?.name, referenceOnly: s.referenceOnly, mime: s.normalized.mime, dataBase64: s.normalized.data }] : [])),
      { reply, at: Date.now() });
    const shown = m.items[m.items.length - 1];
    const takeBack = () => { const at = m.items.indexOf(shown); if (at >= 0) m.items.splice(at, 1); };

    // Nothing goes out while a switch in the Tools menu is not stored: the turn
    // would have a tool the person just took away.
    let tools: ToolPrefs | undefined;
    const toolsReady = async () => {
      let problem = '';
      try { tools = await useChatTools().forSend(id); } catch (err) { problem = err.message; }
      if (!problem && !ctrl.signal.aborted && viewCtrl === ctrl && model.value === m) return true;
      takeBack();
      restoreDraft(id, text);
      if (reply && chatId.value === id) replyTo.value ??= reply;
      if (problem) modelError(m, problem);
      if (viewCtrl === ctrl) { viewCtrl = null; busy.value = false; }
      return false;
    };
    if (!await toolsReady()) return undefined;

    uploading.value = staged.length > 0;
    const { docs, images, failed } = await attachments.commit(id, (message) => modelError(m, message), 'compose', ctrl.signal);
    if (viewCtrl === ctrl) uploading.value = false;
    if (!ctrl.signal.aborted && (failed.length || (!text && !docs.length && !images.length))) {
      takeBack();
      if (failed.length) restoreDraft(id, text);
      if (viewCtrl === ctrl) { viewCtrl = null; busy.value = false; }
      return undefined;
    }
    if (ctrl.signal.aborted || viewCtrl !== ctrl || model.value !== m) {
      takeBack();
      restoreDraft(id, text);
      attachments.restore(id, staged);
      if (viewCtrl === ctrl) { viewCtrl = null; busy.value = false; }
      return;
    }
    // Asked again: an upload takes long enough to switch something meanwhile.
    if (!await toolsReady()) { attachments.restore(id, staged); return undefined; }
    if (shown.kind === 'user') { shown.docs = docs; shown.images = images; }

    let outcome: Outcome | undefined;
    try {
      // Only the new turn goes up. The server replays the rest from its own
      // copy, so a page-sized tool result crosses the wire once, not every turn.
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chatId: id, message, documentIds: docs.map((d) => d.id), images, thinking: useSession().thinkingPick,
          ...(folder ? { folder } : {}), ...(tools ? { tools } : {}), ...(reply ? { replyTo: { seq: reply.seq, to: reply.to } } : {})
        }),
        signal: ctrl.signal
      });
      if (!res.ok) {
        const out = await res.json().catch(() => ({}));
        throw new Error(out.error || `status ${res.status}`);
      }
      useChatTools().sent(id, tools);
      outcome = await consume(res, m);
      if (!outcome.lost) recoveries = 0;
      useChats().load();
    } catch (err) {
      if (err.name !== 'AbortError') modelError(m, err.message);
    } finally {
      if (viewCtrl === ctrl) {
        viewCtrl = null;
        busy.value = false;
        focusTick.value++;
        afterRun(outcome, id);
      }
    }
    return undefined;
  }

  /** Closing the tab no longer stops a turn, so there has to be a way to actually mean it. */
  async function stop() {
    if (uploading.value) { viewCtrl?.abort(); return; }
    if (!chatId.value) return;
    try { await api.post<void>(`/api/chats/${chatId.value}/stop`); } catch (err) { addError(`couldn't stop: ${err.message}`); }
  }

  /* ---------- queued and held input ---------- */

  /** Sends what is typed into the running turn instead of starting a new one. */
  async function queueInput(kind: 'steer' | 'followup') {
    const text = draft.value.trim();
    if (!text || !chatId.value) return;
    draft.value = '';
    // false: the turn finished in the meantime, so this is just the next message.
    const origin = model.value;
    const id = chatId.value;
    const run = viewCtrl;
    const queued = await enqueue(kind, text);
    if (queued === true) return;
    if (queued === false && model.value === origin && (!busy.value || viewCtrl === run) && !draft.value.trim() && !useAttachments().pending.length) {
      draft.value = text;
      busy.value = false;
      await send();
      return;
    }
    held.set(id, [...(held.get(id) || []), { id: newId(), content: text }]);
  }

  /**
   * Queues `text` on the running turn. False when there is no run to take it.
   * One request at a time, in the order typed: the server queues by arrival,
   * and lines sent quickly in parallel can arrive in any order.
   */
  let enqueuing: Promise<unknown> = Promise.resolve();
  function enqueue(kind: string, text: string): Promise<boolean | null> {
    const m = model.value;
    const done = enqueuing.then(() => postQueued(m, kind, text));
    enqueuing = done.catch(() => {});
    return done;
  }
  async function postQueued(m: Model, kind: string, text: string): Promise<boolean | null> {
    try {
      // It may become a turn of its own, so it waits for the Tools menu as a message does.
      if (m.chat.id) await useChatTools().forSend(m.chat.id);
      const out = await api.post<ChatQueueReply>(`/api/chats/${m.chat.id}/queue`, { id: newId(), kind, message: text });
      m.queue = out.items;
    } catch (err) {
      if (err.status === 409) return false;
      modelError(m, err.message);
      return null;
    }
    return true;
  }

  async function removeQueued(item: QueueItem) {
    // 409: already delivered; the transcript shows it, and the next queue event redraws the list.
    try { await api.del<void>(`/api/chats/${chatId.value}/queue/${encodeURIComponent(item.id)}`); } catch (err) {
      if (err.status !== 409) addError(`couldn't remove queued message: ${err.message}`);
    }
  }

  /**
   * A run that was stopped (or failed, or a server that restarted) delivers
   * nothing it had queued. Rather than send it anyway or drop it, it goes back
   * into the composer, to be sent or edited by hand.
   */
  async function reclaimQueue() {
    const m = model.value;
    const items = m.queue;
    if (!items.length || !m.chat.id) return;
    draft.value = [...items.map((i) => i.content), draft.value].filter(Boolean).join('\n\n');
    m.queue = [];
    await Promise.all(items.map((i) => api.del<void>(`/api/chats/${m.chat.id}/queue/${encodeURIComponent(i.id)}`).catch(() => {})));
  }

  /** Alt+Enter while a turn runs: parks what is typed until its send is clicked. */
  function holdInput() {
    const text = draft.value.trim();
    const id = chatId.value;
    if (!text || !id) return;
    draft.value = '';
    held.set(id, [...(held.get(id) || []), { id: newId(), content: text }]);
  }

  function dropHeld(item: Held) {
    const id = chatId.value;
    if (id) held.set(id, (held.get(id) || []).filter((i) => i.id !== item.id));
  }

  /** A held follow-up, confirmed: into the running turn, or as the next message. */
  function sendHeld(item: Held) {
    dropHeld(item);
    if (busy.value) { draft.value = item.content; queueInput('steer'); return; }
    draft.value = [item.content, draft.value.trim()].filter(Boolean).join('\n\n');
    send();
  }

  /* ---------- answering the run ---------- */

  async function approve(callId: string, decision: 'allow' | 'always' | 'deny') {
    await api.post<void>(`/api/chats/${chatId.value}/approve`, { id: callId, decision }).catch(unless409);
  }

  async function answer(qid: string, body: { answer: string } | { skip: true }) {
    await api.post<void>(`/api/chats/${chatId.value}/answer`, { id: qid, ...body }).catch(unless409);
  }

  /**
   * Rewinds the conversation to a question and runs it forward again.
   * Everything after it is gone; reopening the chat redraws what is left and
   * rejoins the run now producing the rest, as a reload mid-turn would.
   */
  async function rewind(payload: Record<string, unknown>): Promise<boolean> {
    const id = chatId.value;
    if (busy.value || !id) return false;
    const origin = navigationVersion.value;
    const view = model.value;
    try { await useChatTools().forSend(id); await api.post<void>(`/api/chats/${id}/edit`, { ...payload, thinking: useSession().thinkingPick }); }
    catch (err) { modelError(view, err.message); return false; }
    if (navigationVersion.value === origin) await openChat(id, { url: false });
    else void useChats().load();
    return true;
  }

  /**
   * The question before a failed turn, when that turn is the chat's last and
   * can be asked again from its error. Not in an assistant thread, whose
   * history is never rewritten.
   */
  function failedQuestion(turnId: string): (UserItem & { seq: number }) | null {
    const items = model.value.items;
    const at = items.findIndex((i) => i.id === turnId);
    if (at < 0 || messenger.value || historyPage.value?.hasLater || items.slice(at + 1).some((i) => i.kind === 'user' || i.kind === 'turn')) return null;
    const q = items.slice(0, at).reverse().find((i): i is UserItem => i.kind === 'user');
    return q && q.seq != null ? { ...q, seq: q.seq } : null;
  }

  /**
   * Try again, from a failed turn's error. A turn that never got anywhere has
   * nothing to lose, so it goes at once; one that did work first says what
   * asking again will throw away, as a retry from the question does.
   */
  async function retryFailed(turnId: string) {
    const q = failedQuestion(turnId);
    if (!q || busy.value) return;
    const turn = model.value.items.find((i): i is Turn => i.id === turnId && i.kind === 'turn');
    const payload = retryPayload(q);
    if (turn && (turn.answer || turn.activity.some((e) => e.kind === 'tool'))) {
      await askAction({ kind: 'retry', itemId: q.id, seq: q.seq, payload });
      return;
    }
    await rewind(payload);
  }

  /* ---------- changing the history: asked, confirmed, then done ---------- */

  /** The question being edited in place (its item id): one at a time, as they share one staging lane. */
  const editing = ref<string | null>(null);
  function beginEdit(itemId: string | null) {
    editing.value = itemId;
    useAttachments().clearEdit();
  }

  /** The change the confirmation dialog is showing, if any. */
  const action = ref<HistoryAction | null>(null);
  let settle: ((confirmed: boolean) => void) | null = null;

  let changingHistory = false;

  /** Ask only when there is a choice to make or existing history to replace. */
  let actionPreview: AbortController | null = null;
  const actionLater = ref(0);
  async function askAction(a: HistoryAction): Promise<boolean> {
    if (busy.value || changingHistory || actionPreview || action.value || !chatId.value) return Promise.resolve(false);
    const origin = model.value;
    const id = chatId.value;
    let items = origin.items;
    if (historyPage.value?.hasLater || historyPage.value?.hasEarlier) {
      const ctrl = new AbortController();
      actionPreview = ctrl;
      try { items = await storedItems(id, ctrl.signal); }
      catch (err) {
        if (!ctrl.signal.aborted && model.value === origin) addError(`Could not check the conversation (${err.message})`);
        return false;
      } finally { if (actionPreview === ctrl) actionPreview = null; }
      if (ctrl.signal.aborted || model.value !== origin || busy.value || loading.value) return false;
    }
    const answer = a.kind === 'delete-answer' || a.kind === 'edit-answer' || (a.kind === 'fork' && a.at === 'answer');
    const question = items.findIndex((item) => item.kind === 'user' && item.seq === a.seq);
    const index = answer && items[question + 1]?.kind === 'turn' ? question + 1 : question;
    if (question < 0) return false;
    const laterTally = tally(items.slice(index + 1));
    actionLater.value = laterTally.questions + laterTally.answers;

    let needsConfirmation = true;
    if (a.kind === 'fork') {
      const copied = tally(items.slice(0, index + 1));
      needsConfirmation = copied.documents + copied.images > 0;
    } else if (a.kind === 'edit-question' || a.kind === 'retry') {
      const later = items.slice(index + 1);
      needsConfirmation = later.some((item) =>
        item.kind === 'user' || item.kind === 'automation' ||
        (item.kind === 'turn' && (item.answer || item.activity.some((event) => event.kind === 'tool'))));
    } else if (a.kind === 'edit-answer') needsConfirmation = false;

    action.value = a;
    if (!needsConfirmation) return confirmAction();
    return new Promise((resolve) => { settle = resolve; });
  }

  function cancelAction() {
    actionPreview?.abort();
    actionPreview = null;
    action.value = null;
    settle?.(false);
    settle = null;
  }

  async function confirmAction({ withFiles = false } = {}) {
    const a = action.value;
    const id = chatId.value;
    action.value = null;
    const done = settle;
    settle = null;
    if (!a || !id || busy.value || changingHistory) {
      done?.(false);
      return false;
    }
    changingHistory = true;
    try {
      const success = await applyHistoryAction(a, id, withFiles);
      done?.(success);
      return success;
    } finally { changingHistory = false; }
  }

  async function applyHistoryAction(a: HistoryAction, id: string, withFiles: boolean): Promise<boolean> {
    const origin = navigationVersion.value;
    const view = model.value;
    const base = `/api/chats/${encodeURIComponent(id)}/questions/${a.seq}`;
    try {
      if (a.kind === 'edit-question') {
        // Files added while editing are uploaded only now, the edit being certain.
        const attachments = useAttachments();
        const added = await attachments.commit(id, (message) => modelError(view, message), 'edit');
        if (added.failed.length || navigationVersion.value !== origin) return false;
        const payload = a.payload as { documentIds?: string[], images?: unknown[] };
        return await rewind({
          ...a.payload,
          documentIds: [...(payload.documentIds || []), ...added.docs.map((d) => d.id)],
          images: [...(payload.images || []), ...added.images.map((i) => ({ mime: i.mime, data: i.dataBase64, referenceOnly: i.referenceOnly }))]
        });
      }
      if (a.kind === 'retry') return await rewind(a.payload);
      if (a.kind === 'fork') {
        // The copy starts with this chat's choices, so they have to be there first.
        await useChatTools().forSend(id);
        const out = await api.post<ChatForkReply>(`${base}/fork`, { at: a.at, withFiles });
        await useChats().load();
        if (navigationVersion.value === origin) await openChat(out.chat.id);
        return true;
      }
      if (a.kind === 'delete-question') await api.del<void>(base);
      else if (a.kind === 'delete-answer') await api.del<void>(`${base}/answer`);
      else await api.patch<void>(`${base}/answer`, { content: a.content });
    } catch (err) { modelError(view, err.message); return false; }
    if (navigationVersion.value === origin) await openChat(id, { url: false, resume: true });
    useChats().load();
    return true;
  }

  /* ---------- wiring ---------- */

  function init() {
    const chats = useChats();
    addEventListener('visibilitychange', () => {
      if (!document.hidden) void chats.load();
    });

    // A run is the server's, so the dot in the sidebar can change without this
    // tab doing anything: polled often while something runs, and now and then
    // otherwise, since an automation starts (and leaves a result) on its own.
    let idlePolls = 0;
    setInterval(async () => {
      const watching = busy.value || chats.chats.some((c) => c.running);
      if (!watching && (document.hidden || ++idlePolls < 8)) return;
      idlePolls = 0;
      await chats.load();
      const id = chatId.value;
      // Running, but this view is not following it: a turn started elsewhere
      // (an automation, another tab), or a stream that ended without saying
      // so. Reloaded rather than rejoined, as the view may hold part of it.
      if (!busy.value && !loading.value && !historyPage.value?.hasLater && id && chats.chats.some((c) => c.id === id && c.running)) openChat(id, { url: false, resume: true });
    }, 4000);
    addEventListener('popstate', () => {
      const id = new URLSearchParams(location.search).get('chat');
      if (id && id !== chatId.value) openChat(id, { url: false });
      else if (!id && chatId.value) newChat({ url: false });
    });
  }

  /** The chat named in the address, else a fresh one. */
  function start() {
    const id = new URLSearchParams(location.search).get('chat');
    if (id) openChat(id, { url: false });
    else newChat({ url: false });
  }

  /**
   * The person's reaction to the answer the message at `seq` got; the same
   * emoji again takes it back. Shown at once, put back if the server refuses.
   */
  async function react(seq: number, emoji: string) {
    const item = model.value.items.find((i): i is UserItem => i.kind === 'user' && i.seq === seq);
    const id = model.value.chat.id;
    if (!item || !id) return;
    const before = item.reactions.user;
    const next = before === emoji ? null : emoji;
    item.reactions = { ...item.reactions, user: next ?? undefined };
    try { await api.post<void>(`/api/chats/${encodeURIComponent(id)}/reactions`, { seq, emoji: next }); }
    catch (err) { item.reactions = { ...item.reactions, user: before }; addError(`Could not react (${err.message})`); }
  }

  return {
    kind, messenger, assistantId, replyTo, react, hasDraft,
    model, busy, uploading, loading, historyPage, historyRefresh, showHistory, ensureHistorySeq, storedItems, navigationVersion, transcriptTarget, draft, draftFolder, focusTick, chatId, empty, heldHere,
    addError, newChat, openChat, send, stop, queueInput, holdInput, dropHeld, sendHeld, removeQueued,
    approve, answer, rewind, failedQuestion, retryFailed, init, start,
    action, actionLater, askAction, cancelAction, confirmAction, editing, beginEdit
  };
});
