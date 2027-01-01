import { EDIT_IMAGE, GENERATE_IMAGE, isImageTool, imageModel } from '../../shared/image_models.ts';
import { imageRun } from '../tools/image_tool.ts';
import { isNothingToday } from '../../shared/assistant.ts';
import { randomUUID } from 'node:crypto';
import { searchAccess } from '../assistant/chat_access.ts';
import { currentDocument, documentToolDef, READ_DOCUMENT } from '../tools/document_tool.ts';
import { SEARCH_CHATS } from '../tools/chat_search_tool.ts';
import { ASSISTANT_KIND, REACT, TINY_ID, resolveAssistant, toolAllowed, approvalPolicy, type ResolvedAssistant } from '../assistant/assistant.ts';
import { runChat } from './llm.ts';
import { previewContext } from './context.ts';
import { fitToWindow, remainingContext, replyReservation } from './compact.ts';
import { detectContextWindow, knownContextWindow } from '../harness/model_info.ts';
import { effectiveConfig, findEntry, mcpServersOf, takesImages, thinkingFor, usesTools, type ModelEntry } from '../config/models.ts';
import { roleSettingsFor } from '../access/policy.ts';
import { logger } from '../log.ts';
import { leavesOut, type ToolPrefs } from '../../shared/tool_prefs.ts';
import type { ChatToolsReply } from '../../shared/api.ts';
import { EVENT, ERROR_KIND } from '../../shared/events.ts';
import { ConnectionError } from '../harness/provider.ts';
import { AUX_KIND, CORPUS, type Store } from '../store/index.ts';
import { writeTitle } from '../harness/title.ts';
import type { ChatRow, QuestionStatus } from '../store/chats.ts';
import type { UserRole } from '../store/users.ts';
import type { Config } from '../config/config.ts';
import type { McpHub } from '../mcp.ts';
import type { Retrieval } from '../retrieval/retrieval.ts';
import type { Emit, StreamEvent, ToolDef } from '../harness/types.ts';
import type { AskOutcome, AskRequest } from '../tools/types.ts';
import type { ApprovalDecision, Approve } from './tool_executor.ts';
import type { ServerResponse } from 'node:http';

const log = logger('retrieval');
const titleLog = logger('title');
/** How long a finished turn's stream waits for its title, so the page gets it in the same stream. */
const TITLE_WAIT_MS = 8000;

const RETAIN_MS = 5 * 60 * 1000;
// A turn can go quiet for minutes (a call waiting on approval, a slow tool),
// and proxies close a stream that idles past ~60 s. A comment line keeps it
// open; the page reads only `data:` frames, so it never sees one.
export const PING_MS = 20 * 1000;

/** The ask_user question a run is waiting on. */
export interface PendingQuestion {
  id: string;
  choices: string[];
  allowFreeText: boolean;
  /** True for the one caller that settled it. */
  settle(status: Exclude<QuestionStatus, 'pending'>, answer?: string | null): boolean;
}

/** One turn in flight; see createRuns. */
export interface Run {
  events: StreamEvent[];
  subs: Set<ServerResponse>;
  ac: AbortController;
  done: boolean;
  baseBefore: number;
  firstSeq: number;
  approvals: Map<string, { name: string; allowAlways: boolean; resolve: (decision: ApprovalDecision) => void }>;
  question: PendingQuestion | null;
  unattended: boolean;
  emit: Emit;
}

export interface RunOptions {
  chat: ChatRow;
  tools: ToolDef[];
  onFinish?: (outcome: { ok: boolean; error: string | null; result: string }) => void;
  historyFromSeq?: number | null;
  unattended?: boolean;
  model?: string | null;
  lead?: string | null;
  instructions?: string | null;
  /** The role of the person the turn is for: its settings apply over the global and per-model ones. */
  role?: UserRole | null;
  /** The thinking level the person asked for; the model's own settings decide whether it applies. */
  thinking?: string | null;
  /** A new chat's first message, used with its reply to generate a title (autoTitle). */
  titleFrom?: string | null;
}

/** The part of the app| null;
}

/** The part of the app a run reads live (built in server.js). */
export interface RunsApp {
  store: Store;
  cfg: Config;
  hub: McpHub;
  retrieval: Retrieval;
  onRunIdle(chatId: string): void;
}

export type Runs = ReturnType<typeof createRuns>;

/**
 * Turns in flight, by chat id.
 *
 * A turn used to live inside its HTTP response: the request's `close` event
 * aborted it, so closing the tab halfway through a twelve-round research run
 * threw the whole thing away, tokens already spent and all. A run is owned by
 * the server instead. The response is only a viewer -- it can come and go,
 * and more than one can watch at once.
 *
 * Every event is kept as well as broadcast, so a viewer that arrives late (a
 * reload, a second tab) replays what it missed from `from` and then follows
 * the rest live. The buffer is per-turn and dropped a few minutes after the
 * turn ends; the transcript itself lives in the store, as it always did.
 *
 * `app` supplies the live cfg and hub, the store and retrieval, and
 * `onRunIdle(chatId)`, called once a chat has nothing running.
 */
export function createRuns(app: RunsApp) {
  // Drop edit state on reconfiguration, including changes to a connector under the same ID.
  let imageConfig = app.cfg;
  let editStates = new Map<string,string>();
  const { store } = app;
  const runs = new Map<string, Run>();

  const get = (chatId: string) => runs.get(chatId);
  const isRunning = (chatId: string) => {
    const run = runs.get(chatId);
    return Boolean(run && !run.done);
  };

  /** Tells everyone watching a chat's run what is queued now. */
  const announceQueue = (chatId: string) => runs.get(chatId)?.emit({ type: EVENT.QUEUE, items: store.chats.listQueued(chatId) });

  /**
   * The assistant a chat is a thread with, resolved against the live config;
   * null for an ordinary chat. A thread whose assistant is gone (deleted
   * since) is an ordinary chat again; one from before assistant_id is Tiny's.
   */
  function assistantOf(chatId: string): ResolvedAssistant | null {
    const row = store.chats.byId(chatId);
    if (row?.kind !== ASSISTANT_KIND) return null;
    const found = store.assistants.byId(row.assistant_id ?? TINY_ID);
    return found ? resolveAssistant(found, app.cfg) : null;
  }

  /**
   * How many tokens a request to the model may hold: its own setting, else
   * what its endpoint says (harness/model_info.ts), else unknown.
   */
  async function windowFor(cfg: Config, entry: ModelEntry | null | undefined): Promise<{ window: number | null; from: 'setting' | 'endpoint' | null }> {
    if (entry?.contextWindow) return { window: entry.contextWindow, from: 'setting' };
    if (!cfg.baseUrl) return { window: null, from: null };
    const n = await detectContextWindow({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey }, cfg.model);
    return { window: n, from: n ? 'endpoint' : null };
  }

  /**
   * What a turn on a chat runs with: the model's settings under the person's
   * role, the system prompt with the assistant's, the person's and the
   * folder's instructions added, and the tools it is offered. Read when the
   * turn starts, not when it was asked for, so an edit saved meanwhile counts.
   * The context meter reads it the same way, so it weighs what a turn sends.
   */
  function turnSetup({ chatId, tools, model, instructions, thinking, role, prefs = store.chats.toolPrefs(chatId) }:
    { chatId: string | null; tools: ToolDef[]; model: string | null; instructions: string | null; thinking: string | null; role: UserRole | null; prefs?: ToolPrefs }) {
    // Always sent when the model has a level. An endpoint that ignores it
    // answers as usual; one that rejects it has the field dropped for the
    // rest of this turn (post() in provider.ts). Nothing is remembered.
    const assistant = chatId ? assistantOf(chatId) : null;
    const think = thinkingFor(app.cfg, model, assistant?.modelSettings?.thinking ?? thinking);
    // The role's settings for this model are looked up by its catalog id, which is how the role editor names it.
    const entry = findEntry(app.cfg, model ?? app.cfg.model);
    const modelId = entry?.id ?? model ?? app.cfg.model;
    const roleSettings = roleSettingsFor(app.cfg, role, modelId);
    const base = { ...effectiveConfig(app.cfg, model, roleSettings, assistant?.modelSettings), thinkingLevel: think?.level ?? null, thinkingSend: think?.send, thinkingValue: think?.value ?? null,
      // Whether tools' pictures may reach this model; a model that turns out to refuse them anyway is handled in post().
      images: takesImages(entry) };
    // A chat moved into a folder, or a folder's prompt edited, counts from the
    // next turn on. The folder's comes last, as the most specific of the three.
    const row = chatId ? store.chats.byId(chatId) : null;
    const folderPrompt = row ? store.chats.folderPromptFor(row) : '';
    const cfg = { ...base, systemPrompt: [
      base.systemPrompt,
      assistant?.prompt ?? '',
      instructions ? `The user's own instructions:\n${instructions}` : '',
      folderPrompt ? `This chat is in the user's folder "${row?.folder}". Instructions for the chats in it:\n${folderPrompt}` : ''
    ].filter(Boolean).join('\n\n') };
    // A model its admin set to no tools gets none, whatever the person's role allows.
    // react is an assistant thread's alone; an assistant gets only the tools it names.
    // A model scoped to some MCP servers gets only their tools, plus the built-ins.
    const serverOf = (name: string) => app.hub.serverOf(name);
    const scoped = mcpServersOf(entry);
    const withoutMemory = (name: string) => { const server = serverOf(name); return server !== null && app.hub.isMemory(server); };
    // What it may read of the person's other chats; with nothing to search, it is not offered the search.
    const searchAs = searchAccess(assistant, app.cfg);
    const image = imageModel(app.cfg.imageGeneration, assistant?.imageModel);
    const available = usesTools(entry)
      ? tools.filter((t) => t.function.name !== SEARCH_CHATS || searchAs.length > 0)
        .filter(t => t.function.name !== GENERATE_IMAGE || (image && image.generate !== false))
        .filter(t => t.function.name !== EDIT_IMAGE || image?.maxReferences)
        // An assistant without memory gets nothing of the servers that hold it.
        .filter((t) => !(assistant?.memory === 'none' && withoutMemory(t.function.name)))
        .filter((t) => (assistant ? toolAllowed(assistant.tools, t.function.name, serverOf) : t.function.name !== REACT))
        .filter((t) => {
          if (!scoped) return true;
          const server = serverOf(t.function.name);
          return server === null || scoped.includes(server);
        }) : [];
    // Last, what this conversation leaves out. It can only take away.
    let offered = available.filter((t) => !leavesOut(prefs, t.function.name, serverOf(t.function.name)));
    const snapshot = app.cfg;
    if (imageConfig !== snapshot) { imageConfig = snapshot; editStates = new Map(); }
    const images = chatId && row && image && offered.some(t => isImageTool(t.function.name))
      ? imageRun(snapshot, image, store, chatId, row.user_id, offered.some(t => t.function.name === EDIT_IMAGE), name => {
        if (app.cfg !== snapshot || !store.chats.get(chatId,row.user_id) || leavesOut(store.chats.toolPrefs(chatId),name,null)) return false;
        if (row.user_id) {
          const user = store.users.get(row.user_id);
          if (!user || user.status !== 'approved' || user.role !== role) return false;
        }
        const current = assistantOf(chatId);
        return current?.imageModel === assistant?.imageModel && current?.model === assistant?.model &&
          (!current || toolAllowed(current.tools, name, serverOf));
      }, editStates) : undefined;
    if (chatId && offered.some(t => t.function.name === READ_DOCUMENT) && currentDocument(store,chatId))
      offered = offered.map(t => t.function.name === READ_DOCUMENT ? documentToolDef(true) : t);
    if (images) offered = offered.map(t => isImageTool(t.function.name) ? images.describe(t) : t);
    // A server's instructions explain its tools: without any of them they are prompt spent on nothing.
    const mcpServers = [...new Set(offered.flatMap((t) => serverOf(t.function.name) ?? []))];
    return { base, cfg, entry, available, image, images, offered, mcpServers, scoped, assistant, searchAs, roleApproval: roleSettings.toolApproval };
  }

  /**
   * What a chat could use (the role's tools, narrowed by its model and its
   * assistant) and what it leaves out of that, for the composer's menu. Out of
   * the same turnSetup as a turn, so the menu cannot offer what a turn would not.
   * A chat not started yet (null) keeps its choices in the page: they come with the request.
   */
  function toolChoice({ chat, tools, model = null, role = null, prefs }:
    { chat: ChatRow | null; tools: ToolDef[]; model?: string | null; role?: UserRole | null; prefs?: ToolPrefs }): ChatToolsReply {
    const persona = chat ? assistantOf(chat.id) : null;
    const { entry, available, scoped, image } = turnSetup({ chatId: chat?.id ?? null, tools, model: persona?.model ?? model, instructions: null, thinking: null, role });
    const brief = (t: ToolDef) => ({ name: t.function.name, description: t.function.description ?? '' });
    const byServer = new Map<string, { name: string; description: string }[]>();
    const builtins: { name: string; description: string }[] = [];
    for (const t of available) {
      const server = app.hub.serverOf(t.function.name);
      if (server === null) builtins.push(brief(t));
      else byServer.set(server, [...(byServer.get(server) ?? []), brief(t)]);
    }
    // One that is down has no tools to list, but someone may be looking for it here.
    const down = usesTools(entry) ? app.hub.inventory().servers.filter((s) => s.status === 'error' && (!scoped || scoped.includes(s.name))
      && !(persona?.memory === 'none' && app.hub.isMemory(s.name)) && (!persona?.tools || persona.tools.includes(s.name))).map((s) => s.name) : [];
    return {
      ...(image && available.some(t => t.function.name === EDIT_IMAGE) ? { imageEditor: { label: image.label || image.id, maxReferences: image.maxReferences ?? 0 } } : {}),
      builtins, prefs: prefs ?? store.chats.toolPrefs(chat?.id ?? null), modelTools: usesTools(entry),
      offForEveryone: app.hub.tools.filter((t) => app.cfg.disabledTools?.includes(t.function.name)).length,
      servers: [...new Set([...byServer.keys(), ...down])].sort().map((name) => ({ name, connected: !down.includes(name), tools: byServer.get(name) ?? [] }))
    };
  }

  /**
   * How full a chat's context is: the request its next turn would send,
   * weighed (chat/context.ts), with the turn's config and catalog entry, which
   * say where the model is served and any window set for it. A chat not
   * started yet (null) is weighed as the new chat it would be.
   */
  async function context({ chat, tools, model = null, instructions = null, thinking = null, role = null, prefs }:
    { chat: ChatRow | null; tools: ToolDef[]; model?: string | null; instructions?: string | null; thinking?: string | null; role?: UserRole | null; prefs?: ToolPrefs }) {
    // As start() does: an assistant answers with the model its definition names.
    const persona = chat ? assistantOf(chat.id) : null;
    const { cfg, entry, offered, mcpServers } = turnSetup({ chatId: chat?.id ?? null, tools, model: persona?.model ?? model, instructions, thinking, role, prefs });
    const { parts, calibrated, overhead, reply, estimated } = previewContext({
      cfg, chatId: chat?.id ?? null, store, tools: offered, mcpServers, hub: app.hub, entryId: entry?.id ?? null
    });
    const { window, from } = await windowFor(cfg, entry);
    // The limit a turn would trim at, fitted under the window as runChat fits it.
    const { maxHistory } = fitToWindow({ threshold: cfg.compactThreshold || 0, maxHistory: cfg.maxHistoryTokens || 0, maxTokens: reply }, { window, overhead });
    const remaining = window ? remainingContext(window, reply, estimated) : null;
    return { parts, calibrated, window, windowFrom: from, historyLimit: maxHistory, reply: cfg.maxTokens ?? null,
      replyReserved: window ? replyReservation(window, reply) : reply, remaining,
      capacityWarning: remaining != null && remaining <= 0 ? 'This conversation is near or beyond the estimated input budget.' : null };

  }

  /**
   * `lead` is a queued follow-up that starts this run: stored after baseBefore
   * and sent as an event, so a live view and a reload each show it once.
   */
  function start({ chat, tools, onFinish, historyFromSeq = null, unattended = false, model = null, lead = null, instructions = null, thinking = null, role = null, titleFrom = null }: RunOptions): Run {
    // An assistant answers with the model its definition (or the workspace's assistantModel) names, whatever was picked.
    const persona = assistantOf(chat.id);
    const picked = model;
    if (persona?.model) model = persona.model;
    const run: Run = {
      events: [],
      subs: new Set(),
      ac: new AbortController(),
      done: false,
      // Where the store stood when the turn began, including the user message
      // that started it. A client reopening mid-turn replays up to here and
      // plays the events over the top.
      baseBefore: store.messages.nextSeq(chat.id),
      firstSeq: historyFromSeq ?? store.messages.nextSeq(chat.id),
      // Tool calls waiting on the user, by call id -> { name, resolve }.
      approvals: new Map(),
      // The ask_user question waiting on the user: { id, settle }, or null.
      question: null,
      unattended,
      emit
    };
    runs.set(chat.id, run);
    // A stop settles every open question as "no", so the loop can unwind
    // instead of waiting forever on a prompt nobody will answer now.
    run.ac.signal.addEventListener('abort', () => {
      for (const { resolve } of run.approvals.values()) resolve('deny');
      run.approvals.clear();
      // Stop ends the run; the question is closed so no late answer revives it.
      run.question?.settle('cancelled');
    }, { once: true });
    // Unattended runs get no asker: the loop refuses gated calls itself.
    const approve: Approve | null = unattended ? null : ({ id, name, allowAlways }) =>
      new Promise((resolve) => run.approvals.set(id, { name, allowAlways, resolve }));

    /**
     * Puts one ask_user question to the user and waits: for an answer, a
     * skip, the timeout, or a stop. Persisted first, so the row decides who
     * settled it; the timer is read from the live config at ask time.
     */
    const askUser = unattended ? null : ({ question, choices, allowFreeText }: AskRequest): Promise<AskOutcome> => {
      if (run.ac.signal.aborted) return Promise.resolve({ answered: false, reason: 'cancelled' });
      // Calls are sequential, so a second one can only arrive after the first
      // settled; this is the guard should that ever change.
      if (run.question) return Promise.resolve({ answered: false, reason: 'busy' });
      const id = randomUUID();
      const seconds = Math.max(0, Number(roleSettingsFor(app.cfg, role).askUserTimeoutSeconds ?? app.cfg.askUserTimeoutSeconds) || 0);
      const deadline = seconds ? Date.now() + seconds * 1000 : null;
      store.chats.addQuestion(chat.id, { id, question, choices, allowFreeText, deadline });
      return new Promise((resolve) => {
        let timer: NodeJS.Timeout | undefined;
        const settle = (status: Exclude<QuestionStatus, 'pending'>, answer: string | null = null) => {
          if (!store.chats.settleQuestion(id, status, answer)) return false;
          clearTimeout(timer);
          if (run.question?.id === id) run.question = null;
          emit({ type: EVENT.QUESTION_DONE, id, status, answer });
          resolve(status === 'answered' ? { answered: true, answer: answer! } : { answered: false, reason: status });
          return true;
        };
        run.question = { id, choices, allowFreeText, settle };
        if (deadline) timer = setTimeout(() => settle('timeout'), seconds * 1000);
        emit({ type: EVENT.QUESTION, id, question, choices, allowFreeText, deadline, timeoutSeconds: seconds });
      });
    };

    function emit(event: StreamEvent) {
      run.events.push(event);
      for (const sub of run.subs) {
        try { sub.write(`data: ${JSON.stringify(event)}\n\n`); } catch { run.subs.delete(sub); }
      }
    }

    emit({ type: EVENT.CHAT, id: chat.id, title: chat.title });
    // The chat keeps the model its turn ran on, so a later pick elsewhere or a
    // new default does not move it (modelFor reads it back). An assistant's
    // own model is its definition's, not the thread's: kept, it would outlive
    // a change to the assistant.
    if (picked && !persona?.model) store.chats.setModel(chat.id, picked);
    if (lead != null) {
      store.messages.add(chat.id, { role: 'user', content: lead });
      emit({ type: EVENT.USER, content: lead });
    }
    emit({ type: EVENT.QUEUE, items: store.chats.listQueued(chat.id) });

    // Steering is interactive input: an unattended run never takes any, so
    // it cannot swallow what someone typed into a chat an automation shares.
    const takeInput = unattended ? null : () => {
      const items = store.chats.takeQueued(chat.id, { kind: 'steer' });
      if (items.length) emit({ type: EVENT.QUEUE, items: store.chats.listQueued(chat.id) });
      return items.map((i) => i.content);
    };

    /**
     * The opening exchange names the chat. A rename made during the reply or
     * the title request wins over the stand-in title captured at the start.
     */
    async function nameChat(cfg: Config, message: string, reply: string) {
      if (store.chats.byId(chat.id)?.title !== chat.title) return;
      const request = writeTitle({
        cfg, message, reply, emit: () => {}, signal: AbortSignal.any([run.ac.signal, AbortSignal.timeout(60_000)]),
        onUsage: (usage) => { if (usage) store.usage.addAuxiliary(chat.id, { kind: AUX_KIND.TITLE, model: cfg.model, usage }); }
      }).then((title) => {
        if (title && !run.ac.signal.aborted && store.chats.retitle(chat.id, chat.title, title)) emit({ type: EVENT.CHAT, id: chat.id, title });
      }).catch((err) => { if (!run.ac.signal.aborted) titleLog.warn(`naming chat ${chat.id} failed: ${err.message}`); });
      // The title can reach the same stream until the wait expires. The sidebar polls for later updates.
      let wait: NodeJS.Timeout | undefined;
      await Promise.race([request, new Promise<void>((resolve) => { wait = setTimeout(resolve, TITLE_WAIT_MS); })]);
      clearTimeout(wait);
    }

    // Not awaited: the run outlives the request that started it.
    void (async () => {
      try {
        const { base, cfg, entry, images, offered, mcpServers, assistant, searchAs, roleApproval } = turnSetup({ chatId: chat.id, tools: unattended || historyFromSeq != null ? tools.filter(t => t.function.name !== EDIT_IMAGE) : tools, model, instructions, thinking, role });
        // Turned off in settings: its threads stay, but nothing new runs in them.
        if (assistant && app.cfg.assistantEnabled === false) throw new Error('Assistants are turned off in settings.');
        // Snapshot discovery before kicking off the probe. This turn never waits for it.
        const contextWindow = entry?.contextWindow ?? (cfg.baseUrl ? knownContextWindow({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey }, cfg.model) : null);
        if (!entry?.contextWindow && cfg.baseUrl) void windowFor(cfg, entry);
        const reply = await runChat({
          images,
          contextWindow, cfg, entryId: entry?.id ?? null, chatId: chat.id, store, tools: offered, mcpServers, hub: app.hub, emit, signal: run.ac.signal, historyFromSeq, unattended, approve, takeInput, askUser,
          workspaceAll: app.cfg.toolApproval === 'all', roleApproval, searchAs,
          assistant: assistant && {
            policy: approvalPolicy(assistant.approval, app.hub), screenshots: assistant.screenshots, plain: assistant.plain,
            replyPass: assistant.replyPass, persona: assistant.memory === 'own' ? assistant.id : null
          }
        });
        if (titleFrom?.trim() && base.autoTitle !== false && reply && !isNothingToday(reply) && !run.ac.signal.aborted) {
          await nameChat(base, titleFrom, reply);
        }
      } catch (err) {
        emit(run.ac.signal.aborted ? { type: EVENT.ERROR, error: 'Stopped.', kind: ERROR_KIND.STOPPED }
          : err instanceof ConnectionError ? { type: EVENT.ERROR, error: err.message, detail: err.detail, kind: ERROR_KIND.CONNECTION }
            : { type: EVENT.ERROR, error: err.message });
      } finally {
        store.chats.touch(chat.id);
        run.done = true;
        app.retrieval.ingest(CORPUS.CHATS, chat.id).catch((err) => log.error(`embedding chat ${chat.id} failed: ${err.message}`));
        // The run would go idle here, so the oldest queued item starts the
        // next one -- in this same synchronous block, so nothing queued before
        // `done` flipped can be missed. A stop or failure delivers nothing:
        // the queue stays put and the client hands it back to the composer.
        const ok = !run.events.some((event) => event.type === EVENT.ERROR) && !run.ac.signal.aborted;
        const next = ok && !unattended ? store.chats.takeQueued(chat.id, { first: true })[0] : null;
        const rows = store.messages.list(chat.id, run.firstSeq);
        const answer = rows.findLast((m) => m.role === 'assistant' && !m.tool_calls_json);
        const result = answer?.content ?? '';
        const shouldDeliver = unattended ? !ok || !isNothingToday(result) : ok && Boolean(result.trim()) && !isNothingToday(result);
        const delivery = shouldDeliver && !run.ac.signal.aborted
          ? answer ?? rows.find((m) => m.role === 'user')
          : undefined;
        if (delivery) {
          const through = store.chats.deliver(chat.id, delivery.seq);
          if (through != null) emit({ type: EVENT.DELIVERY, through });
        }
        if (next) {
          emit({ type: EVENT.NEXT_RUN });
          // The chat's model as it is now: one picked while this turn ran
          // (already checked by its route) is the one the follow-up was sent under.
          const current = store.chats.byId(chat.id) ?? chat;
          start({ chat: current, tools, model: current.model ?? model, lead: next.content, instructions, thinking, role });
        }
        // What an automation's record keeps: the error with what lay under it, as nobody watched it happen.
        const failed = run.events.find((event) => event.type === EVENT.ERROR);
        const why = failed && [failed.error, failed.detail].filter(Boolean).join(': ');
        try { onFinish?.({
          ok,
          error: (why as string | undefined) || (run.ac.signal.aborted ? 'Stopped.' : null),
          result
        }); } catch { /* a run observer cannot disrupt chat teardown */ }
        for (const sub of run.subs) { try { sub.end(); } catch { /* already gone */ } }
        run.subs.clear();
        // Held briefly so a client reconnecting a second later still gets the
        // tail of the turn rather than a 404.
        setTimeout(() => { if (runs.get(chat.id) === run) runs.delete(chat.id); }, RETAIN_MS).unref();
        queueMicrotask(() => app.onRunIdle(chat.id));
      }
    })();

    return run;
  }

  /** Points one response at a run: the backlog from `from`, then the live rest. */
  function attach(run: Run, res: ServerResponse, from: number) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive'
    });
    for (const ev of run.events.slice(from)) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    if (run.done) return res.end();
    run.subs.add(res);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* closing */ } }, PING_MS);
    ping.unref();
    // A viewer leaving is just a viewer leaving. The run keeps going.
    res.on('close', () => { clearInterval(ping); run.subs.delete(res); });
    return undefined;
  }

  return { get, isRunning, start, attach, announceQueue, context, toolChoice, assistantOf };
}
