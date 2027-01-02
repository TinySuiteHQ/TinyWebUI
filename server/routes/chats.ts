import { EDIT_IMAGE } from '../../shared/image_models.ts';
import { isWireMime } from '../files/images.ts';
import { json, readJson, oneOf, TURN_LIMIT } from '../http.ts';
import { SEARCH_AS, replyNote, quoteOf, splitReplyNote } from '../../shared/assistant.ts';
import { LockedError } from '../config/config.ts';
import { hasEndpoint, findEntry, isClosed, takesImages, THINKING_CHOICES } from '../config/models.ts';
import { modelsFor } from '../access/policy.ts';
import { CORPUS, toView } from '../store/index.ts';
import { setOverride } from '../config/approval.ts';
import { actor } from '../access/auth_gate.ts';
import { normalizeUpload } from '../files/images.ts';
import { attachmentNote, splitAttachmentNotes } from '../../shared/attachment_note.ts';
import { FEATURE } from '../../shared/features.ts';
import type { Route, RouteDeps } from './types.ts';
import type { ServerResponse } from 'node:http';
import type { Auth, SignedIn } from '../access/auth_gate.ts';
import type { ChatRow } from '../store/chats.ts';
import type { Scope } from '../store/scope.ts';
import { readToolPrefs, type ToolPrefs } from '../../shared/tool_prefs.ts';
import type { ChatToolsReply, ChatListReply, ContextReply, ChatDetailReply, ChatQuestionsReply, ChatForkReply, ChatRenameReply, ChatQueueReply, ChatOutlineReply, ChatArtifactsReply } from '../../shared/api.ts';

const MAX_IMAGES = 8;

const NO_IMAGES = 'this model does not take images: pick another model, or ask an admin to switch images on for it';

/** The thinking level a send asked for, if it names one; whether the model allows it is runs' call. */
const thinkingAsked = (body: Record<string, unknown>) => (oneOf(body.thinking, THINKING_CHOICES) ? body.thinking : null);
const F = FEATURE.CHAT;

/** Images and documents on a turn need their own features, whatever the route. */
function refusedFeature(auth: Auth, { images, documentIds }: { images?: unknown; documentIds?: unknown }) {
  if (Array.isArray(images) && images.length && !auth.features.has(FEATURE.IMAGES)) return FEATURE.IMAGES;
  if (Array.isArray(documentIds) && documentIds.length && !auth.features.has(FEATURE.ATTACHMENTS)) return FEATURE.ATTACHMENTS;
  return null;
}

export function chatRoutes({ config, instructionsFor, modelFor, retrieval, runs, saveConfig, store, toolsFor }: Pick<RouteDeps, 'config' | 'instructionsFor' | 'modelFor' | 'retrieval' | 'runs' | 'saveConfig' | 'store' | 'toolsFor'>): Route[] {
  const noChat = (res: ServerResponse) => json(res, 404, { error: 'no such chat' });
  const BUSY = 'that chat is still working; stop it first';

  /** The chat and the question a history change names, or the answer that refuses it. */
  function question(res: ServerResponse, userId: Scope, id: string, seq: string): { ok: true } | { ok: false } {
    if (!store.chats.get(id, userId)) { noChat(res); return { ok: false }; }
    // Rewriting history under a turn that is still reading it would leave the
    // run answering from a transcript that no longer exists.
    if (runs.isRunning(id)) { json(res, 409, { error: BUSY }); return { ok: false }; }
    if (!store.chats.replyTo(id, Number(seq))) { json(res, 404, { error: 'no such question in this chat' }); return { ok: false }; }
    return { ok: true };
  }
  // Search reads turns live, so a removed one is gone from it at once; an
  // edited one has its vector redone in the background.
  const reindex = (id: string) => { retrieval.ingest(CORPUS.CHATS, id).catch(() => {}); };

  /** What a chat not made yet leaves out, as the page holds it: sent along until there is a chat to keep it. */
  const draftPrefs = (url: URL): ToolPrefs | undefined => {
    try { return readToolPrefs(JSON.parse(url.searchParams.get('tools') ?? '')) ?? undefined; } catch { return undefined; }
  };
  const choice = (auth: SignedIn, chat: ChatRow | null, prefs?: ToolPrefs): ChatToolsReply =>
    runs.toolChoice({ chat, tools: toolsFor(auth.features), model: modelFor(auth.user?.id, auth.role, chat), role: auth.role, prefs });

  const vision = (chat: ChatRow | null, model: string) =>
    takesImages(findEntry(config(), (chat && runs.assistantOf(chat.id)?.model) || model));
  const editor = (auth: SignedIn, chat: ChatRow | null, prefs?: ToolPrefs) => {
    const info = choice(auth,chat,prefs);
    return info.prefs.disabledTools.includes(EDIT_IMAGE) ? undefined : info.imageEditor;
  };
  return [
    { method: 'GET', path: /^\/api\/chat\/image-editor$/, feature: F, handle: ({ res, auth, url }) => {
      const id = url.searchParams.get('id');
      const chat = id ? store.chats.get(id,auth.userId) : null;
      if (id && !chat) return noChat(res);
      return json(res,200,{ imageEditor: editor(auth,chat) } satisfies Pick<ChatToolsReply,'imageEditor'>);
    } },
    // The tools a chat uses, and which of them it leaves out. This is one
    // conversation's own choice: it narrows what the role, the model and the
    // assistant allow, and changes nothing for any other chat or person.
    { method: 'GET', path: /^\/api\/chat\/tools$/, feature: FEATURE.TOOLS, handle: ({ res, auth }) => json(res, 200, choice(auth, null)) },

    { method: 'GET', path: /^\/api\/chats\/([\w.-]+)\/tools$/, feature: FEATURE.TOOLS, handle: ({ res, auth, params: [id] }) => {
      const chat = store.chats.get(id, auth.userId);
      return chat ? json(res, 200, choice(auth, chat)) : noChat(res);
    } },

    // Counts from the chat's next turn on; one that is running keeps the tools it started with.
    { method: 'PATCH', path: /^\/api\/chats\/([\w.-]+)\/tools$/, feature: FEATURE.TOOLS, handle: async ({ req, res, auth, params: [id] }) => {
      const body = await readJson(req);
      const chat = store.chats.get(id, auth.userId);
      if (!chat) return noChat(res);
      const prefs = readToolPrefs({ ...store.chats.toolPrefs(id), ...body });
      if (!prefs) return json(res, 400, { error: 'disabledServers and disabledTools must be lists of names' });
      store.chats.setToolPrefs(id, prefs, auth.userId);
      return json(res, 200, choice(auth, chat));
    } },

    // How full a chat's context is, for the composer's meter; without `chat`,
    // a new chat's (its system prompt and tools). The window is the model's
    // own setting, else what its endpoint says, else unknown (runs.windowFor).
    { method: 'GET', path: /^\/api\/context$/, feature: F, handle: async ({ res, auth, url }) => {
      const id = url.searchParams.get('chat');
      const chat = id ? store.chats.get(id, auth.userId) : null;
      if (id && !chat) return noChat(res);
      const model = modelFor(auth.user?.id, auth.role, chat);
      const found = await runs.context({ chat, tools: toolsFor(auth.features), model, thinking: thinkingAsked({ thinking: url.searchParams.get('thinking') }), instructions: instructionsFor(auth.user?.id), role: auth.role, ...(chat ? {} : { prefs: draftPrefs(url) }) });
      return json(res, 200, { ...found, used: found.parts.reduce((n, p) => n + p.tokens, 0) } satisfies ContextReply);
    } },

    // Each question's seq, so a view drawn from a live stream (which has none)
    // can edit and delete without reloading the whole transcript.
    { method: 'GET', path: /^\/api\/chats\/([\w.-]+)\/questions$/, feature: F, handle: ({ res, auth, params: [id] }) => {
      if (!store.chats.get(id, auth.userId)) return noChat(res);
      return json(res, 200, { seqs: store.messages.questionSeqs(id) } satisfies ChatQuestionsReply);
    } },

    // A question goes with everything after it: the chat ends just before it.
    { method: 'GET', path: /^\/api\/chats\/([\w.-]+)\/outline$/, feature: F, handle: ({ res, auth, params: [id] }) => {
      if (!store.chats.get(id, auth.userId)) return noChat(res);
      return json(res, 200, { questions: store.messages.outline(id) } satisfies ChatOutlineReply);
    } },

    { method: 'GET', path: /^\/api\/chats\/([\w.-]+)\/artifacts$/, feature: F, handle: ({ res, auth, params: [id] }) => {
      if (!store.chats.get(id, auth.userId)) return noChat(res);
      return json(res, 200, {
        images: store.messages.imageLibrary(auth.userId, -1, id).map(({ messageId, index, mime, filename }) =>
          ({ messageId, index, mime, ...(filename ? { filename } : {}) })),
        outputs: store.outputs.library(auth.userId, -1, id)
      } satisfies ChatArtifactsReply);
    } },

    { method: 'GET', path: /^\/api\/chats\/([\w.-]+)\/image\/(\d+)\/(\d+)$/, feature: F, handle: ({ res, auth, params: [id, messageId, index] }) => {
      if (!store.chats.get(id, auth.userId)) return noChat(res);
      const img = store.messages.image(Number(messageId), Number(index), auth.userId, id);
      if (!img || !isWireMime(img.mime)) return json(res, 404, { error: 'no such image' });
      res.writeHead(200, { 'content-type': img.mime, 'content-length': img.data.length });
      res.end(img.data);
    } },

    { method: 'DELETE', path: /^\/api\/chats\/([\w.-]+)\/questions\/(\d+)$/, feature: F, handle: ({ res, auth, params: [id, seq] }) => {
      if (!question(res, auth.userId, id, seq).ok) return;
      store.chats.truncateFrom(id, Number(seq));
      reindex(id);
      return json(res, 200, { ok: true });
    } },

    // An answer goes with everything after it; the question stays, to be retried.
    { method: 'DELETE', path: /^\/api\/chats\/([\w.-]+)\/questions\/(\d+)\/answer$/, feature: F, handle: ({ res, auth, params: [id, seq] }) => {
      if (!question(res, auth.userId, id, seq).ok) return;
      const reply = store.chats.replyTo(id, Number(seq)) || [];
      if (!reply.length) return json(res, 404, { error: 'that question has no answer yet' });
      store.chats.truncateFrom(id, reply[0].seq);
      reindex(id);
      return json(res, 200, { ok: true });
    } },

    // A new chat branched from this one, listed under it. `at: 'question'`
    // ends the fork on the question (unanswered, to be asked again there);
    // 'answer' takes its answer too. `withFiles` copies the attached
    // documents and images as well.
    { method: 'POST', path: /^\/api\/chats\/([\w.-]+)\/questions\/(\d+)\/fork$/, feature: F, handle: async ({ req, res, auth, params: [id, seq] }) => {
      const { at, withFiles } = await readJson(req);
      if (!oneOf(at, ['question', 'answer'] as const)) return json(res, 400, { error: "at must be 'question' or 'answer'" });
      if (!question(res, auth.userId, id, seq).ok) return;
      const reply = store.chats.replyTo(id, Number(seq)) || [];
      const through = at === 'answer' && reply.length ? reply.at(-1)!.seq : Number(seq);
      const out = store.chats.fork(id, through, { userId: auth.userId, withFiles: withFiles === true, passageSettings: retrieval.passageSettings() });
      if (!out) return noChat(res);
      for (const docId of out.documentIds) retrieval.ingest(CORPUS.DOCUMENTS, docId).catch(() => {});
      reindex(out.chat.id);
      return json(res, 201, { chat: { id: out.chat.id, title: out.chat.title, parent_id: out.chat.parent_id }, documents: out.documentIds.length } satisfies ChatForkReply);
    } },

    // The answer's text rewritten in place; nothing runs again.
    { method: 'PATCH', path: /^\/api\/chats\/([\w.-]+)\/questions\/(\d+)\/answer$/, feature: F, handle: async ({ req, res, auth, params: [id, seq] }) => {
      const { content } = await readJson(req, TURN_LIMIT);
      if (typeof content !== 'string' || !content.trim()) return json(res, 400, { error: 'content is required' });
      if (!question(res, auth.userId, id, seq).ok) return;
      if (!store.chats.editAnswer(id, Number(seq), content)) return json(res, 404, { error: 'that question has no answer to edit' });
      reindex(id);
      return json(res, 200, { ok: true });
    } },

    // `running` is what puts the dot in the sidebar: a turn belongs to the
    // server, so a chat can be working while nothing is watching it. `unread`:
    // an automation finished a run there that its owner has not opened yet.
    { method: 'GET', path: /^\/api\/chats$/, feature: F, handle: ({ res, auth }) => {
      const { unread, folders } = store.chats.unreadChats(auth.userId);
      return json(res, 200, {
        chats: store.chats.list(200, auth.userId).map((c) => ({
          ...c, running: runs.isRunning(c.id), unread: unread.has(c.id), unreadThrough: unread.get(c.id) ?? 0
        })),
        unreadCount: unread.size, unreadFolders: folders, unreadByChat: Object.fromEntries(unread)
      } satisfies ChatListReply);
    } },

    // Separate from GET /api/chats/:id, which reads a chat without meaning
    // its owner looked at it (a page reloading a chat to pick a run back up).
    { method: 'POST', path: /^\/api\/chats\/([\w.-]+)\/read$/, feature: F, handle: async ({ req, res, auth, params: [id] }) => {
      const { through } = await readJson(req);
      if (typeof through !== 'number' || !Number.isSafeInteger(through) || through < 1) {
        return json(res, 400, { error: 'Supply the delivery id that was displayed.' });
      }
      // A caller can acknowledge its own current deliveries but cannot set a future cursor.
      if (!store.chats.markRead(id, auth.userId, through)) return noChat(res);
      return json(res, 200, { ok: true });
    } },

    { method: 'GET', path: /^\/api\/chats\/([\w.-]+)$/, feature: F, handle: ({ res, auth, params: [id], url }) => {
      const found = store.chats.get(id, auth.userId);
      if (!found) return noChat(res);
      const run = runs.get(found.id);
      const live = run && !run.done;
      const params = url.searchParams;
      const numberParam = (key: string) => {
        const raw = params.get(key);
        return raw === null ? undefined : /^\d+$/.test(raw) ? Number(raw) : NaN;
      };
      const limit = numberParam('limit') ?? 60;
      const before = numberParam('before');
      const after = numberParam('after');
      const around = numberParam('around');
      const cursors = [before, around, after].filter((n) => n !== undefined);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 120 || cursors.length > 1
          || cursors.some((n) => !Number.isSafeInteger(n))) return json(res, 400, { error: 'invalid history page' });
      const end = live ? run.baseBefore : store.messages.nextSeq(found.id);
      const paged = params.has('limit') || before !== undefined || around !== undefined || after !== undefined;
      const slice = paged ? store.messages.page(found.id, limit, end, { before, around, after }) : null;
      const messages = (slice?.messages ?? store.messages.list(found.id, 0, end)).map((row) => {
        const view = toView(row);
        if (!(paged || params.get('images') === 'references') || !view.images) return view;
        return { ...view, images: view.images.flatMap((image, index) => {
          if (!image || typeof image.mime !== 'string') return [];
          const { mime, filename } = image;
          return [{ mime, ...(image.referenceOnly === true && { referenceOnly: true }), ...(typeof filename === 'string' ? { filename } : {}), messageId: row.id, index }];
        }) };
      });
      return json(res, 200, {
        id: found.id,
        title: found.title,
        kind: found.kind || null,
        assistantId: found.assistant_id || null,
        folder: found.folder || null,
        epoch: found.epoch,
        // A turn in flight has already written some of itself to the store.
        // Cutting the transcript back to where the turn began lets the client
        // replay the settled part and then play the run's events over the top,
        // instead of rendering the same rounds twice.
        messages,
        ...(slice ? { page: slice.page } : {}),
        running: Boolean(live),
        unreadThrough: store.chats.unread(found.id).through,
        firstUnreadSeq: found.kind ? store.chats.firstUnreadSeq(found.id, auth.userId) : null,
        queued: store.chats.listQueued(found.id),
        tasks: store.chats.visibleTasks(found.id),
        documents: store.documents.list(found.id)
      } satisfies ChatDetailReply);
    } },

    { method: 'DELETE', path: /^\/api\/chats\/([\w.-]+)$/, feature: F, handle: ({ res, auth, params: [id] }) => {
      if (!store.chats.get(id, auth.userId)) return noChat(res);
      store.chats.delete(id, auth.userId);
      return json(res, 200, { ok: true });
    } },

    // Renaming and pinning are the person's own arrangement; neither moves the chat up the list.
    // `searchable`: whether other chats' search_chats may find it. A live thread's is its assistant's to say.
    { method: 'PATCH', path: /^\/api\/chats\/([\w.-]+)$/, feature: F, handle: async ({ req, res, auth, params: [id] }) => {
      const found = store.chats.get(id, auth.userId);
      if (!found) return noChat(res);
      const { title, pinned, searchable } = await readJson(req);
      if (title === undefined && pinned === undefined && searchable === undefined) return json(res, 400, { error: 'nothing to change: send title, pinned or searchable' });
      if (title !== undefined && (typeof title !== 'string' || !title.trim())) return json(res, 400, { error: 'the title cannot be blank' });
      if (pinned !== undefined && typeof pinned !== 'boolean') return json(res, 400, { error: 'pinned must be true or false' });
      if (searchable !== undefined && typeof searchable !== 'boolean') return json(res, 400, { error: 'searchable must be true or false' });
      if (searchable !== undefined && found.assistant_id) return json(res, 409, { error: 'who may search this conversation is set on its assistant' });
      if (typeof title === 'string') store.chats.rename(id, title, auth.userId);
      if (typeof pinned === 'boolean') store.chats.pin(id, pinned, auth.userId);
      if (typeof searchable === 'boolean') store.chats.setSearchable(id, searchable, auth.userId);
      const row = store.chats.get(id, auth.userId);
      return json(res, 200, { title: row?.title ?? '', pinned: row?.pinned_at != null, searchable: row != null && row.search_as !== SEARCH_AS.NONE } satisfies ChatRenameReply);
    } },

    { method: 'GET', path: /^\/api\/chats\/([\w.-]+)\/stream$/, feature: F, handle: ({ res, auth, url, params: [id] }) => {
      if (!store.chats.get(id, auth.userId)) return noChat(res);
      const run = runs.get(id);
      if (!run) return json(res, 404, { error: 'nothing running' });
      return runs.attach(run, res, Number(url.searchParams.get('from')) || 0);
    } },

    // The model chip with a chat open: picks the model this chat runs on from
    // its next turn, leaving the person's default (what new chats start on)
    // and every other chat where they are. Limited as /api/me/prefs is.
    { method: 'POST', path: /^\/api\/chats\/([\w.-]+)\/model$/, feature: F, handle: async ({ req, res, auth, params: [id] }) => {
      const found = store.chats.get(id, auth.userId);
      if (!found) return noChat(res);
      if (!auth.features.has(FEATURE.MODEL_PICKER)) return json(res, 403, { error: 'feature not available to your role', feature: FEATURE.MODEL_PICKER });
      const { model } = await readJson(req);
      if (typeof model !== 'string' || !model.trim()) return json(res, 400, { error: 'model must be a model id' });
      const cfg = config();
      const entry = findEntry(cfg, model.trim());
      if (isClosed(cfg) && !entry) return json(res, 403, { error: 'that model is not available to you' });
      const key = entry && isClosed(cfg) ? entry.id : model.trim();
      const allowed = modelsFor(cfg, auth.role);
      if (allowed !== '*' && !allowed.includes(key)) return json(res, 403, { error: 'that model is not available to you' });
      store.chats.setModel(id, key);
      return json(res, 200, { model: modelFor(auth.user?.id, auth.role, store.chats.byId(id)) });
    } },

    // Rewriting a question and answering it again. Asking the same question
    // again is the same operation with the same text, so there is one route.
    { method: 'POST', path: /^\/api\/chats\/([\w.-]+)\/edit$/, feature: F, handle: async ({ req, res, auth, params: [id] }) => {
      const found = store.chats.get(id, auth.userId);
      if (!found) return noChat(res);
      // Rewriting history under a turn that is still reading it would leave
      // the run answering a question that no longer exists.
      if (runs.isRunning(id)) return json(res, 409, { error: 'that chat is still working; stop it first' });

      const body = await readJson(req, TURN_LIMIT);
      const { seq, message, documentIds, removeDocumentIds, images } = body;
      if (runs.isRunning(id)) return json(res, 409, { error: 'that chat is still working; stop it first' });
      if (!store.chats.get(id, auth.userId)) return noChat(res);
      const questionSeq = typeof seq === 'number' || (typeof seq === 'string' && /^\d+$/.test(seq)) ? Number(seq) : NaN;
      if (!Number.isSafeInteger(questionSeq) || questionSeq < 0) return json(res, 400, { error: 'seq must name a question of your own' });
      const refused = refusedFeature(auth, body);
      if (refused) return json(res, 403, { error: 'feature_disabled', feature: refused });
      const text = String(message ?? '').trim();
      if (!text) return json(res, 400, { error: 'message is required' });
      const target = store.messages.list(id, questionSeq, questionSeq + 1)[0];
      if (!target || target.role !== 'user') {
        return json(res, 400, { error: 'seq must name a question of your own' });
      }

      const storedImages = toView(target).images ?? [];
      const kept = Array.isArray(images) ? images.flatMap((img) => {
        if (typeof img?.mime === 'string' && typeof img?.data === 'string') return [img];
        if (img?.messageId !== target.id || !Number.isSafeInteger(img.index) || img.index < 0) return [];
        const image = storedImages[img.index];
        return image?.data ? [image] : [];
      }) : [];
      const model = modelFor(auth.user?.id, auth.role, found);
      if (kept.length > MAX_IMAGES) return json(res,400,{ error: 'Too many images' });
      if (kept.some(i => i.referenceOnly !== true) && !vision(found,model)) return json(res,400,{ error: NO_IMAGES });
      const selected = kept.filter(i => i.referenceOnly === true).length;
      if (selected && selected > (editor(auth,found)?.maxReferences ?? 0)) return json(res,400,{ error: 'Image editing is unavailable or too many sources were selected' });
      for (const [i,img] of kept.entries()) {
        const normalized = await normalizeUpload(img.mime,img.data);
        if (normalized.error !== undefined) return json(res,400,{ error: normalized.error });
        kept[i] = { mime: normalized.mime, data: normalized.data, ...(img.referenceOnly === true && { referenceOnly: true }),
          ...(typeof img.filename === 'string' && { filename: img.filename.slice(0,200) }) };
      }
      if (runs.isRunning(id) || store.messages.list(id,questionSeq,questionSeq+1)[0]?.id !== target.id) return json(res,409,{ error: 'Conversation changed' });
      store.chats.truncateFrom(id, Number(seq));
      // A document is chat-scoped, not part of the message row that just got
      // truncated, so dropping one during edit takes an explicit delete --
      // this is the only place that happens. Nothing survives that would
      // still reference it: truncateFrom already took every later message
      // (the only other place a reference could live) with it.
      for (const docId of Array.isArray(removeDocumentIds) ? removeDocumentIds : []) {
        const doc = store.documents.get(docId, auth.userId);
        if (doc?.chat_id === id) store.documents.delete(docId, auth.userId);
      }
      let content = text;
      for (const docId of Array.isArray(documentIds) ? documentIds : []) {
        const doc = store.documents.get(docId, auth.userId);
        if (doc?.chat_id === id) content += attachmentNote(doc);
      }
      store.messages.add(id, { role: 'user', content, ...(kept.length ? { images: kept } : {}) });

      // The run is started but not streamed back here. The client reloads the
      // rewound transcript and then attaches, the same path a reload takes,
      // rather than reading a stream through a response it also has to
      // redraw behind.
      runs.start({ chat: found, tools: toolsFor(auth.features), model, instructions: instructionsFor(auth.user?.id), thinking: thinkingAsked(body), role: auth.role });
      return json(res, 200, { ok: true, running: true });
    } },

    // The user's answer to an approval prompt in the transcript.
    { method: 'POST', path: /^\/api\/chats\/([\w.-]+)\/approve$/, feature: F, handle: async ({ req, res, auth, params: [chatId] }) => {
      if (!store.chats.get(chatId, auth.userId)) return noChat(res);
      const { id, decision } = await readJson(req);
      if (!oneOf(decision, ['allow', 'always', 'deny'] as const)) {
        return json(res, 400, { error: 'decision must be allow, always or deny' });
      }
      const run = runs.get(chatId);
      const pending = typeof id === 'string' ? run?.approvals.get(id) : undefined;
      if (!pending) return json(res, 409, { error: 'that call is no longer waiting' });
      const always = decision === 'always' && pending.allowAlways && auth.isAdmin && auth.features.has(FEATURE.TOOLS);
      run!.approvals.delete(id as string);
      if (always) {
        try {
          saveConfig(setOverride(config(), pending.name, 'auto'), actor(auth));
        } catch (err) {
          pending.resolve('allow');
          if (!(err instanceof LockedError)) throw err;
          return json(res, 200, { ok: true });
        }
      }
      pending.resolve(decision === 'always' && !always ? 'allow' : decision);
      return json(res, 200, { ok: true });
    } },

    // The user's answer to an ask_user question, or `skip` to let the run
    // continue without one. Only the run's own open question can be
    // answered; anything else (answered, timed out, stopped) is a 409.
    { method: 'POST', path: /^\/api\/chats\/([\w.-]+)\/answer$/, feature: F, handle: async ({ req, res, auth, params: [chatId] }) => {
      if (!store.chats.get(chatId, auth.userId)) return noChat(res);
      const { id, answer, skip } = await readJson(req, TURN_LIMIT);
      const gone = () => json(res, 409, { error: 'that question is no longer waiting' });
      const pending = runs.get(chatId)?.question;
      if (!pending || pending.id !== id) return gone();
      if (skip === true) return pending.settle('skipped') ? json(res, 200, { ok: true }) : gone();
      const text = String(answer ?? '').trim();
      if (!text) return json(res, 400, { error: 'answer is required' });
      if (!pending.allowFreeText && !pending.choices.includes(text)) {
        return json(res, 400, { error: 'answer must be one of the offered choices' });
      }
      return pending.settle('answered', text) ? json(res, 200, { ok: true }) : gone();
    } },

    // Input sent while a turn is running. Refused when nothing interactive
    // is running (send it normally) and while an automation holds the chat.
    { method: 'POST', path: /^\/api\/chats\/([\w.-]+)\/queue$/, feature: F, handle: async ({ req, res, auth, params: [chatId] }) => {
      if (!store.chats.get(chatId, auth.userId)) return noChat(res);
      const { id, kind, message } = await readJson(req, TURN_LIMIT);
      const text = String(message ?? '').trim();
      if (!text) return json(res, 400, { error: 'message is required' });
      if (!oneOf(kind, ['steer', 'followup'] as const)) return json(res, 400, { error: 'kind must be steer or followup' });
      if (typeof id !== 'string' || !/^[\w.-]{1,64}$/.test(id)) return json(res, 400, { error: 'id is required' });
      const run = runs.get(chatId);
      if (!run || run.done) return json(res, 409, { error: 'nothing is running; send it as a message' });
      if (run.unattended) return json(res, 409, { error: 'an automation is running in this chat; wait for it to finish' });
      store.chats.addQueued(chatId, { id, kind, content: text });
      runs.announceQueue(chatId);
      return json(res, 200, { ok: true, items: store.chats.listQueued(chatId) } satisfies ChatQueueReply);
    } },

    { method: 'DELETE', path: /^\/api\/chats\/([\w.-]+)\/queue\/([\w.-]+)$/, feature: F, handle: ({ res, auth, params: [chatId, itemId] }) => {
      if (!store.chats.get(chatId, auth.userId)) return noChat(res);
      const removed = store.chats.deleteQueued(chatId, itemId);
      runs.announceQueue(chatId);
      return json(res, removed ? 200 : 409, removed ? { ok: true } : { error: 'already delivered' });
    } },

    { method: 'POST', path: /^\/api\/chats\/([\w.-]+)\/stop$/, feature: F, handle: ({ res, auth, params: [chatId] }) => {
      if (!store.chats.get(chatId, auth.userId)) return noChat(res);
      runs.get(chatId)?.ac.abort();
      return json(res, 200, { ok: true });
    } },

    { method: 'POST', path: /^\/api\/chat$/, feature: F, handle: async ({ req, res, auth }) => {
      const body = await readJson(req, TURN_LIMIT);
      const { chatId, message, documentIds, images } = body;
      const refused = refusedFeature(auth, body);
      if (refused) return json(res, 403, { error: 'feature_disabled', feature: refused });
      // Ids go into SQL and into URLs the page builds, so they must look like one.
      if (chatId != null && (typeof chatId !== 'string' || !/^[\w.-]{1,128}$/.test(chatId))) return json(res, 400, { error: 'chatId must be an id' });
      // The client no longer ships the transcript: it sends the new turn and
      // the server replays what it already holds. That is what stops a
      // page-sized tool result from crossing the wire on every message.
      const owned = chatId ? store.chats.get(chatId, auth.userId) : null;
      // An existing chat runs on its own model; a new one starts on the person's.
      const model = modelFor(auth.user?.id, auth.role, owned);
      if (!hasEndpoint(config(), model)) return json(res, 400, { error: 'No model is connected yet: an admin adds a connector and its models in Settings.' });
      if (!message) return json(res, 400, { error: 'message is required' });
      if (Array.isArray(images) && images.length) {
        if (images.length > MAX_IMAGES) return json(res,400,{ error: 'Too many images' });
        if (images.some(i => i?.referenceOnly !== true) && !vision(owned,model)) return json(res,400,{ error: NO_IMAGES });
        const selected = images.filter(i => i?.referenceOnly === true);
        if (selected.length) {
          const info = editor(auth,owned,owned ? undefined : readToolPrefs(body.tools) ?? undefined);
          if (!info || selected.length > info.maxReferences) return json(res,400,{ error: info ? 'Too many editing sources' : 'Image editing is unavailable' });
        }
      }

      // Images ride directly on the message as OpenAI multimodal content
      // parts -- unlike a document there is no text to extract, so the bytes
      // have to go up with the turn that attached them. The page has prepared
      // them already; this is a cheap passthrough then, and the check for
      // callers that skipped it. Checked before anything is stored, so an image
      // that cannot go refuses the turn, with why, instead of vanishing from it.
      const imgs = [];
      for (const img of Array.isArray(images) ? images.slice(0, MAX_IMAGES) : []) {
        // The name is kept only so the Files page can label the image.
        const filename = typeof img?.filename === 'string' && img.filename ? img.filename.slice(0, 200) : null;
        const normalized = await normalizeUpload(img?.mime, img?.dataBase64);
        if (normalized.error !== undefined) return json(res, 400, { error: `${filename ?? 'an image'} ${normalized.error}` });
        imgs.push({ ...(img?.referenceOnly === true && { referenceOnly: true }), mime: normalized.mime, data: normalized.data, ...(filename ? { filename } : {}) });
      }

      // Someone else's id is "no such chat", never a primary-key clash.
      if (chatId && !owned && store.chats.byId(chatId)) return noChat(res);
      let chat = owned || store.chats.create({ id: chatId ?? undefined, title: String(message).slice(0, 60) }, auth.userId)!;
      // A chat started inside a folder is filed there before its first turn runs, so that turn already reads the
      // folder's instructions. Only on the first message (an upload may have made the chat a moment before), and
      // only into a folder of this person's: later moves go through the folder.
      const { folder } = body;
      if (typeof folder === 'string' && folder && auth.features.has(FEATURE.FOLDERS) && store.messages.nextSeq(chat.id) === 0
          && store.chats.listFolders(auth.userId).includes(folder)) {
        chat = store.chats.organize(chat.id, { folder }, auth.userId) ?? chat;
      }

      // Chosen in the composer before there was a chat to keep it: its first turn already goes without them.
      const prefs = readToolPrefs(body.tools);
      if (prefs && auth.features.has(FEATURE.TOOLS) && store.messages.nextSeq(chat.id) === 0) store.chats.setToolPrefs(chat.id, prefs, auth.userId);

      // Attachments are surfaced as plain text inline notes rather than a
      // system-prompt change, the same idiom compact.js uses for a compacted
      // artifact -- the model sees "[Attached document: ...]" in the message
      // it's already reading and knows to call read_document on the id.
      let content = String(message);
      // A reply to an earlier message (the assistant chat): the model reads a
      // note naming it and quoting it, and the page draws the quote back.
      const replyTo = body.replyTo as { seq?: unknown, to?: unknown } | undefined;
      if (replyTo && typeof replyTo.seq === 'number' && Number.isSafeInteger(replyTo.seq) && (replyTo.to === 'you' || replyTo.to === 'assistant')) {
        const said = store.messages.turnText(chat.id, replyTo.seq, replyTo.to === 'assistant');
        if (said) content = replyNote({ seq: replyTo.seq, to: replyTo.to, quote: quoteOf(splitReplyNote(splitAttachmentNotes(said).text).text) }) + content;
      }
      for (const id of Array.isArray(documentIds) ? documentIds : []) {
        if (typeof id !== 'string') continue;
        const doc = store.documents.get(id, auth.userId);
        if (!doc || doc.chat_id !== chat.id) continue;
        content += attachmentNote(doc);
      }

      // The title uses what the user wrote and the reply, with attachment and quote notes left out of the prompt.
      const titleFrom = store.messages.nextSeq(chat.id) === 0 ? String(message) : null;
      store.messages.add(chat.id, { role: 'user', content, ...(imgs.length ? { images: imgs } : {}) });

      // The turn is started, not awaited. Closing the tab detaches a
      // listener; it no longer kills the work, and the answer is in the store
      // whether or not anyone was watching when it landed.
      const existing = runs.get(chat.id);
      const run = existing && !existing.done
        ? existing
        : runs.start({ chat, tools: toolsFor(auth.features), model, instructions: instructionsFor(auth.user?.id), thinking: thinkingAsked(body), role: auth.role, titleFrom });
      return runs.attach(run, res, 0);
    } }
  ];
}
