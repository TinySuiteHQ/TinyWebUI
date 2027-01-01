import { json, readJson } from '../http.ts';
import { imageCatalog, imageChoices } from '../../shared/image_models.ts';
import { FEATURE } from '../../shared/features.ts';
import { isReaction, splitReplyNote, quoteOf, CORE_TOOLS, TINY_ID, type AssistantDef } from '../../shared/assistant.ts';
import { splitAttachmentNotes } from '../../shared/attachment_note.ts';
import { effectiveConfig, enabledEntries, findEntry, isClosed, thinkingView } from '../config/models.ts';
import { modelsFor, roleSettingsFor } from '../access/policy.ts';
import { COMMON_MODEL_KEYS } from '../../shared/settings.ts';
import { assistantPrompt, ensureThread, updateAssistant } from '../assistant/assistant.ts';
import { forgetOwnMemory } from '../assistant/memory.ts';
import { checkDefinition, accessProblems, toFile } from '../assistant/definition.ts';
import { ownerOf } from '../store/scope.ts';
import { isBundled } from '../config/bundled.ts';
import { audit } from '../audit.ts';
import { actor } from '../access/auth_gate.ts';
import type { Route, RouteDeps } from './types.ts';
import type { SignedIn } from '../access/auth_gate.ts';
import { CONFIG_OWNED, type Assistant } from '../store/assistants.ts';
import type { AssistantDefaultsReply, AssistantModelView, AssistantsReply, AssistantListing, AssistantDetailReply, AssistantToolsReply } from '../../shared/api.ts';

/**
 * Assistants (assistant/assistant.ts): listed like a messenger's
 * conversations, made, edited and deleted, and each person's thread with one
 * found (made on first open). A thread itself is read, streamed and written
 * through the ordinary chat routes. Reactions are here too.
 *
 * Who may do what: anyone with chat makes and edits their own; a shared one
 * (everyone sees it) takes settings to make, edit or delete, as Tiny does.
 */
export function assistantRoutes({ store, runs, scheduler, config, modelFor, toolsFor, hub }: Pick<RouteDeps, 'store' | 'runs' | 'scheduler' | 'config' | 'modelFor' | 'toolsFor' | 'hub'>): Route[] {
  // Read per request: a Save in settings counts at once.
  const enabled = () => config().assistantEnabled !== false;
  const canShare = (auth: SignedIn) => auth.features.has(FEATURE.SETTINGS);
  const fromConfig = (a: Assistant) => a.builtin === CONFIG_OWNED;
  const editable = (a: Assistant, auth: SignedIn) => !fromConfig(a) && (a.shared ? canShare(auth) : a.userId === ownerOf(auth.userId));
  const inFile = { error: 'this assistant is set in the config file: change it there' };
  const off = { error: 'Assistants are turned off in settings' };

  function listing(a: Assistant, auth: SignedIn, thread = store.chats.findThread(a.id, auth.userId)): AssistantListing {
    const unread = thread ? store.chats.unread(thread.id) : { count: 0, through: 0 };
    const said = thread ? store.messages.lastSaid(thread.id) : null;
    const text = said ? (said.role === 'user' ? splitReplyNote(splitAttachmentNotes(said.content).text).text : said.content) : '';
    const model = a.def.model || config().assistantModel || null;
    return {
      id: a.id, name: a.def.name, ...(a.def.description ? { description: a.def.description } : {}),
      avatar: a.def.avatar ?? { kind: 'emoji', emoji: '🤖', color: 'slate' },
      shared: a.shared, builtin: a.builtin === TINY_ID, fromConfig: fromConfig(a), editable: editable(a, auth), deletable: editable(a, auth) && !a.builtin,
      imageModel: a.def.imageModel, model, chatId: thread?.id ?? null, unread: unread.count > 0, unreadCount: unread.count, unreadThrough: unread.through,
      running: thread ? runs.isRunning(thread.id) : false,
      last: said ? { text: quoteOf(text), at: said.at, from: said.role === 'user' ? 'you' : 'assistant' } : null,
      activeAt: thread?.updated_at ?? null
    };
  }

  function detail(a: Assistant, auth: SignedIn): AssistantDetailReply {
    return { ...listing(a, auth), def: a.def };
  }

  const accessOf = (def: Partial<AssistantDef>, auth: SignedIn, shared: boolean) =>
    accessProblems(def, { cfg: config(), role: auth.role, canShare: canShare(auth), shared });

  const bad = (res: Parameters<Route['handle']>[0]['res'], problems: string[]) => json(res, 400, { error: problems.join('; '), problems });

  return [
    // Every assistant this person sees, with their thread's state: the list in the sidebar.
    { method: 'GET', path: /^\/api\/assistants$/, feature: FEATURE.CHAT, handle: ({ res, auth }) => {
      const reply: AssistantsReply = { enabled: enabled(), canShare: canShare(auth), assistants: [] };
      if (!reply.enabled) return json(res, 200, reply satisfies AssistantsReply);
      const threads = store.chats.threads(auth.userId);
      reply.assistants = store.assistants.visible(auth.userId).map((a) => listing(a, auth, threads.get(a.id) ?? null));
      return json(res, 200, reply satisfies AssistantsReply);
    } },

    // Preview the same defaults as turnSetup, without returning provider
    // credentials, system prompts or entries outside the person's catalog.
    { method: 'GET', path: /^\/api\/assistants\/editor\/defaults$/, feature: FEATURE.CHAT, handle: ({ res, auth, url }) => {
      const cfg = config();
      const id = url.searchParams.get('id');
      const thread = id ? store.chats.findThread(id, auth.userId) : null;
      const allowed = modelsFor(cfg, auth.role);
      const permits = (key: string) => allowed === '*' || allowed.includes(key);
      const view = (key: string): AssistantModelView => {
        const entry = findEntry(cfg, key);
        const role = roleSettingsFor(cfg, auth.role, entry?.id ?? key);
        const active = effectiveConfig(cfg, key, role, cfg.assistantDefaults.modelSettings);
        const values = Object.fromEntries(COMMON_MODEL_KEYS.filter(k => active[k] != null).map(k => [k, active[k]]));
        const thinking = thinkingView(entry?.thinking);
        const requested = cfg.assistantDefaults.modelSettings?.thinking;
        const effort = requested && thinking ? (thinking.choices.includes(requested) ? requested : thinking.default) : undefined;
        return {
          id: entry?.id ?? key, name: entry?.label || entry?.id || key, thinking, values: { ...values, thinking: effort },
          enforced: COMMON_MODEL_KEYS.filter(k => Object.hasOwn(role, k)),
          toolApproval: cfg.toolApproval === 'all' ? 'all' : active.toolApproval
        };
      };
      const fallback = cfg.assistantModel || modelFor(auth.user?.id, auth.role, thread);
      const entry = findEntry(cfg, fallback);
      const catalog = auth.features.has(FEATURE.MODEL_PICKER) ? enabledEntries(cfg).filter(e => permits(e.id)).map(e => view(e.id)) : [];
      const inherited = permits(entry?.id ?? fallback) && (entry || !isClosed(cfg)) ? view(fallback) : null;
      return json(res, 200, {
        imageModels: auth.features.has(FEATURE.IMAGE_CREATE) || auth.features.has(FEATURE.IMAGE_EDIT) ? imageChoices(cfg.imageGeneration) : [],
        defaultImageModel: imageCatalog(cfg.imageGeneration).defaultModel,
        catalog, inherited, defaults: cfg.assistantDefaults,
        replies: { replyPass: cfg.assistantReplyPass, noEmDashes: cfg.assistantNoEmDashes, screenshots: cfg.assistantScreenshots },
        ...(id === TINY_ID && canShare(auth) ? { tinyPrompt: assistantPrompt(cfg) } : {}),
        tinyTime: cfg.assistantCheckIn, ordinarySearch: cfg.chatSearchAssistants
      } satisfies AssistantDefaultsReply);
    } },

    // What an assistant may be given: the person's tools by server, and which servers hold memory.
    { method: 'GET', path: /^\/api\/assistants\/tools$/, feature: FEATURE.CHAT, handle: ({ res, auth }) => {
      const h = hub();
      const servers = new Map<string, { name: string; description?: string }[]>();
      const builtins: { name: string; description?: string }[] = [];
      for (const t of toolsFor(auth.features)) {
        const row = { name: t.function.name, ...(t.function.description ? { description: t.function.description.split('\n')[0]!.slice(0, 200) } : {}) };
        const server = h.serverOf(t.function.name);
        if (server == null) builtins.push(row);
        else servers.set(server, [...(servers.get(server) ?? []), row]);
      }
      return json(res, 200, {
        servers: [...servers].sort(([a], [b]) => a.localeCompare(b)).map(([name, tools]) => ({
          name, memory: h.isMemory(name),
          // A server marked as no memory, or the bundled search, may keep its data apart too, but that is no memory.
          ownMemory: h.keepsApart(name) && (h.isMemory(name) || (h.servers[name]?.memory === undefined && !isBundled(h.servers[name]!))), tools
        })),
        // The harness's own are always there, so they are not a choice.
        builtins: builtins.filter((b) => !(CORE_TOOLS as readonly string[]).includes(b.name))
      } satisfies AssistantToolsReply);
    } },

    { method: 'POST', path: /^\/api\/assistants$/, feature: FEATURE.CHAT, handle: async ({ req, res, auth }) => {
      if (!enabled()) return json(res, 403, off);
      const body = await readJson(req, 512 * 1024);
      const shared = body.shared === true;
      if (shared && !canShare(auth)) return json(res, 403, { error: 'only someone who may change the workspace can share an assistant' });
      const { def, problems } = checkDefinition(body.def);
      problems.push(...accessOf(def, auth, shared));
      if (problems.length) return bad(res, problems);
      const made = store.assistants.create(def as AssistantDef, { shared }, auth.userId);
      if (shared) audit('assistant.create', { by: actor(auth), id: made.id, name: made.def.name });
      return json(res, 201, detail(made, auth) satisfies AssistantDetailReply);
    } },

    { method: 'GET', path: /^\/api\/assistants\/([\w.-]+)$/, feature: FEATURE.CHAT, handle: ({ res, auth, params: [id] }) => {
      const a = store.assistants.get(id, auth.userId);
      if (!a) return json(res, 404, { error: 'no such assistant' });
      return json(res, 200, detail(a, auth) satisfies AssistantDetailReply);
    } },

    // The definition as a file, to keep or to create again elsewhere (`tinywebui assistants create`).
    { method: 'GET', path: /^\/api\/assistants\/([\w.-]+)\/export$/, feature: FEATURE.CHAT, handle: ({ res, auth, params: [id] }) => {
      const a = store.assistants.get(id, auth.userId);
      if (!a) return json(res, 404, { error: 'no such assistant' });
      const name = a.def.name.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'assistant';
      res.setHeader('content-disposition', `attachment; filename="${name}.assistant.json"`);
      return json(res, 200, toFile(a.def));
    } },

    // Replaces the fields sent; null clears the optional ones.
    { method: 'PATCH', path: /^\/api\/assistants\/([\w.-]+)$/, feature: FEATURE.CHAT, handle: async ({ req, res, auth, params: [id] }) => {
      const a = store.assistants.get(id, auth.userId);
      if (!a) return json(res, 404, { error: 'no such assistant' });
      if (fromConfig(a)) return json(res, 409, inFile);
      if (!editable(a, auth)) return json(res, 403, { error: a.shared ? 'only someone who may change the workspace can edit a shared assistant' : 'not yours to edit' });
      const body = await readJson(req, 512 * 1024);
      const { def, problems } = checkDefinition(body.def, { partial: true });
      problems.push(...accessOf(def, auth, a.shared));
      if (problems.length) return bad(res, problems);
      const { saved, checkInChanged } = updateAssistant(store, a, def, auth.userId, {
        timezone: typeof body.timezone === 'string' ? body.timezone : undefined,
        automations: auth.features.has(FEATURE.AUTOMATIONS), cfg: config()
      });
      if (checkInChanged) scheduler.arm();
      if (a.shared) audit('assistant.update', { by: actor(auth), id: a.id, name: saved.def.name });
      return json(res, 200, detail(saved, auth) satisfies AssistantDetailReply);
    } },

    // ?memories=delete also deletes what it remembered on its own, for everyone who has a thread with it.
    // ?thread=delete deletes the caller's own conversation with it too; anyone else's stays, as an ordinary chat.
    { method: 'DELETE', path: /^\/api\/assistants\/([\w.-]+)$/, feature: FEATURE.CHAT, handle: async ({ res, url, auth, params: [id] }) => {
      const a = store.assistants.get(id, auth.userId);
      if (!a) return json(res, 404, { error: 'no such assistant' });
      if (fromConfig(a)) return json(res, 409, inFile);
      if (a.builtin) return json(res, 400, { error: `${a.def.name} is built in: turn assistants off in settings instead` });
      if (!editable(a, auth)) return json(res, 403, { error: 'not yours to delete' });
      const thread = store.chats.findThread(a.id, auth.userId);
      if (thread && runs.isRunning(thread.id)) return json(res, 409, { error: 'a reply is still being written: stop it first' });
      const forget = url.searchParams.get('memories') === 'delete';
      if (forget) {
        const threads = store.chats.threadsWith(a.id);
        if (threads.some((t) => runs.isRunning(t.id))) return json(res, 409, { error: 'a reply is still being written: stop it first' });
        // First, and the assistant only after: a failure leaves it there to try again.
        try { for (const owner of new Set([ownerOf(auth.userId), ...threads.map((t) => t.user_id)])) await forgetOwnMemory(hub(), owner, a.id); }
        catch (err) { return json(res, 502, { error: `Its memories could not all be deleted (${(err as Error).message}), so it was kept. Try again, or keep its memories.` }); }
        audit('assistant.forget', { by: actor(auth), id: a.id });
      }
      if (url.searchParams.get('thread') === 'delete') {
        // Looked up again: forgetting its memories takes a while. Before the assistant, which lets go of its threads.
        const own = store.chats.findThread(a.id, auth.userId);
        if (own) store.chats.delete(own.id, auth.userId);
      }
      store.assistants.delete(a.id);
      if (a.shared) audit('assistant.delete', { by: actor(auth), id: a.id, name: a.def.name });
      scheduler.arm();
      return json(res, 200, { ok: true });
    } },

    // The person's thread with it, made on first open with its daily check-in
    // in the timezone the browser reports. Opening it again changes nothing.
    { method: 'POST', path: /^\/api\/assistants\/([\w.-]+)\/thread$/, feature: FEATURE.CHAT, handle: async ({ req, res, auth, params: [id] }) => {
      if (!enabled()) return json(res, 403, off);
      const a = store.assistants.get(id, auth.userId);
      if (!a) return json(res, 404, { error: 'no such assistant' });
      const { timezone } = await readJson(req);
      ensureThread(store, a, auth.userId, {
        timezone: typeof timezone === 'string' ? timezone : undefined,
        automations: auth.features.has(FEATURE.AUTOMATIONS), cfg: config()
      });
      scheduler.arm();
      return json(res, 200, listing(a, auth) satisfies AssistantListing);
    } },

    // The person's reaction to the answer a message got (null clears it).
    { method: 'POST', path: /^\/api\/chats\/([\w.-]+)\/reactions$/, feature: FEATURE.CHAT, handle: async ({ req, res, auth, params: [chatId] }) => {
      const { seq, emoji } = await readJson(req);
      if (!store.chats.get(chatId, auth.userId)) return json(res, 404, { error: 'no such chat' });
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) return json(res, 400, { error: 'seq must be a message number' });
      if (emoji !== null && !isReaction(emoji)) return json(res, 400, { error: 'not one of the reactions' });
      if (!store.messages.setReaction(chatId, seq, 'user', emoji)) return json(res, 404, { error: 'no such message' });
      return json(res, 200, { ok: true });
    } }
  ];
}
