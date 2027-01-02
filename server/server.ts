import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { watch, existsSync, type FSWatcher } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { dirname } from 'node:path';

import { createConfigSource, LockedError, ConfigError, configProblems, redactSecrets, type Config, type ConfigOptions, type ConfigSource, type McpServers, type McpServerSpec } from './config/config.ts';
import { syncDeclared, themeFileProblems } from './config/declared.ts';
import { McpHub, missingCommand, type Principal } from './mcp.ts';
import { serversIdentityProblems, claimValue, LOCAL_PRINCIPAL } from './access/mcp_identity.ts';
import { isClosed, findEntry, effectiveConfig } from './config/models.ts';
import { Store, SCHEMA_VERSION } from './store/index.ts';
import { fingerprint, featuresFor, modelsFor, customizeFor, roleSettingsFor, SECRET_KEYS } from './access/policy.ts';
import { ensureSetupCode, setupCodeOff, setupNotice } from './access/setup_code.ts';
import { applyAccessPolicy } from './access/auth.ts';
import { audit } from './audit.ts';
import { logger } from './log.ts';
import { resolveAuth, isSignedIn, type Auth } from './access/auth_gate.ts';
import { json, HttpError, SECURITY_HEADERS, crossSite, badHost, serveStatic, pageBuilt } from './http.ts';
import { expandToolDef, callExpand } from './tools/context_tool.ts';
import { documentToolDef, callReadDocument } from './tools/document_tool.ts';
import { askToolDef, callAskUser } from './tools/ask_tool.ts';
import { chatSearchToolDef, callSearchChats } from './tools/chat_search_tool.ts';
import { taskToolDef, callManageTasks } from './tools/task_tool.ts';
import { testServer } from './mcp_test.ts';
import { serversIn, withServers } from './config/mcp_edit.ts';
import { mcpToolDef, callManageMcp, MANAGE_MCP, type McpEditor } from './tools/mcp_tool.ts';
import { automationToolDef, manageAutomation, MANAGE_AUTOMATION } from './automations/automation.ts';
import { createFileToolDef, callCreateFile, generateImageToolDef, GENERATE_IMAGE } from './tools/output_tool.ts';
import { editImageToolDef } from './tools/image_tool.ts';
import { EDIT_IMAGE, imageCatalog, isImageTool } from '../shared/image_models.ts';
import { rasterType } from './files/image_type.ts';
import { stripMetadata } from './files/image_metadata.ts';
import { reactToolDef, callReact } from './assistant/assistant.ts';
import { assistantToolDef, callManageAssistant, changesAccess } from './assistant/assistant_tool.ts';
import { ownMemory, forgetOwnMemory } from './assistant/memory.ts';
import { overrideFor } from './config/approval.ts';
import { Retrieval } from './retrieval/retrieval.ts';
import { loadEmbedder, resolveRetrieval, defaultModelsDir, type Embedder } from './retrieval/embedding.ts';
import { forgetContextWindows } from './harness/model_info.ts';
import { createRuns, type Runs } from './chat/runs.ts';
import { createScheduler, type Scheduler } from './automations/scheduler.ts';
import type { RetrievalMode } from './config/config.ts';
import type { UserRole } from './store/users.ts';
import type { ToolDef } from './harness/types.ts';
import type { Route, RouteDeps, ToolsView } from './routes/types.ts';
import type { ConfigReply, McpTestReply } from '../shared/api.ts';
import { authRoutes } from './routes/auth.ts';
import { settingsRoutes } from './routes/settings.ts';
import { mcpRoutes } from './routes/mcp.ts';
import { libraryRoutes } from './routes/library.ts';
import { automationRoutes } from './routes/automations.ts';
import { documentRoutes } from './routes/documents.ts';
import { imageRoutes } from './routes/images.ts';
import { faviconRoutes } from './routes/favicons.ts';
import { outputRoutes } from './routes/outputs.ts';
import { assistantRoutes } from './routes/assistant.ts';
import { chatRoutes } from './routes/chats.ts';
import { adminRoutes } from './routes/admin.ts';
import { integrationsRoutes } from './routes/integrations.ts';
import { themeRoutes } from './routes/themes.ts';
import { transferRoutes } from './routes/transfer.ts';
import { EVENT } from '../shared/events.ts';
import { FEATURE } from '../shared/features.ts';
import { externalIdentity, hasAccounts } from '../shared/settings.ts';

const log = logger('server');

/** What every part of the server shares; see `app` in start(). */
export interface App {
  version: string;
  source: ConfigSource;
  store: Store;
  retrieval: Retrieval;
  cfg: Config;
  hub: McpHub;
  runs: Runs;
  scheduler: Scheduler;
  saveConfig(patch: Record<string, unknown>, by?: string): Config;
  refreshConfig(): void;
  auditMcp(by: string | undefined, before: string, change?: { action: string; name: string }): void;
  mcpEdit: McpEditor;
  multiUser(): boolean;
  /** The model a turn uses; `chat` is the chat it runs in, whose own model wins while the role still allows it. */
  modelFor(userId: string | null | undefined, role: UserRole | null | undefined, chat?: { model: string | null } | null): string;
  instructionsFor(userId: string | null | undefined): string | null;
  toolsFor(features: Set<string>): ToolDef[];
  ownerFeatures(userId: string | null): Set<string>;
  toolsView(): ToolsView;
  configFor(auth: Auth): ConfigReply;
  applyServers(servers: McpServers, also?: string[]): Promise<void>;
  testServer(name: string, spec: McpServerSpec, signal?: AbortSignal): Promise<McpTestReply>;
  onRunIdle(chatId: string): void;
}

export interface StartOptions extends ConfigOptions {
  port?: number;
  host?: string;
  /** Stands in for the embedding model (tests). */
  embedder?: Embedder;
  /** false: do not watch the config files for edits. */
  watch?: boolean;
}

/** The HTTP server start() returns, with its reload and teardown. */
export interface TinyServer extends Server {
  reload(reason: string): Promise<boolean>;
  shutdown(): Promise<void>;
}

const VERSION = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;

/**
 * Every API route, with the feature it needs (null: any signed-in caller, or
 * anyone for the pre-auth routes the auth gate lets through). Dispatch and
 * permission are the same table, so a route cannot ship without a decision
 * about who may use it. First match wins.
 */
function routeTable(app: App, setupCodeRequired = () => false): Route[] {
  // What route groups may ask for. Each group's signature names the part it
  // uses; config and hub change at runtime, so they are read through
  // accessors rather than captured.
  const deps: RouteDeps = {
    store: app.store, runs: app.runs, scheduler: app.scheduler, retrieval: app.retrieval,
    source: app.source, version: app.version,
    config: () => app.cfg, hub: () => app.hub,
    saveConfig: (patch, by) => app.saveConfig(patch, by), refreshConfig: () => app.refreshConfig(),
    auditMcp: (by, before, change) => app.auditMcp(by, before, change), applyServers: (servers, also) => app.applyServers(servers, also),
    testServer: (name, spec, signal) => app.testServer(name, spec, signal),
    multiUser: () => app.multiUser(), modelFor: (userId, role, chat) => app.modelFor(userId, role, chat),
    instructionsFor: (userId) => app.instructionsFor(userId),
    toolsFor: (features) => app.toolsFor(features), toolsView: () => app.toolsView(), configFor: (auth) => app.configFor(auth)
  };
  return [
    ...authRoutes(deps, setupCodeRequired), ...settingsRoutes(deps), ...mcpRoutes(deps), ...libraryRoutes(deps),
    ...automationRoutes(deps), ...documentRoutes(deps), ...imageRoutes(deps), ...faviconRoutes(deps), ...outputRoutes(deps), ...assistantRoutes(deps), ...chatRoutes(deps), ...adminRoutes(deps),
    ...integrationsRoutes(deps), ...themeRoutes(deps), ...transferRoutes(deps)
  ];
}

// Handlers only read their dependencies when called, so a stub lists the table.
export const API_ROUTES = routeTable({} as App).map((r) => [r.method, r.path, r.feature]);

function enabledImageTool(cfg: Config, name: string) {
  return !isImageTool(name) || imageCatalog(cfg.imageGeneration).models.some(m => m.enabled !== false &&
    (name === EDIT_IMAGE ? !!m.maxReferences : m.generate !== false));
}

// Fields a non-admin never sees: credentials (every SECRET_KEYS key, whatever
// its name), and where the deployment's trust boundary sits.
const ADMIN_ONLY_FIELDS = /^(apiKey|keyHint|connectors|authPassword|sessionSecret|google|oidc|baseUrl|trusted|adminEmails|imageGeneration$|models$)/;

const LOOPBACK_BINDS = ['127.0.0.1', '::1', 'localhost'];
/** The meta-table name of the one-time pass that strips stored images' metadata. */
const PASS_IMAGE_METADATA = 'image-metadata-stripped';

/**
 * Starts an instance. Everything but port/host is optional and passed to
 * createConfigSource: `config` (keys set here win and are locked in the UI),
 * `configFile` (a path, or false for none), `mcpServers`, `mcpFile`, `dbPath`.
 */
export async function start({ port = 7777, host = '127.0.0.1', ...sourceOpts }: StartOptions = {}): Promise<TinyServer> {
  const source = createConfigSource(sourceOpts);
  const initial = source.load();
  const problems = configProblems(initial);
  if (!problems.length) problems.push(...themeFileProblems(initial.themes, source.dataDir()));
  if (problems.length) throw new Error(problems.join('\n'));
  if (initial.authMode === 'local' && !LOOPBACK_BINDS.includes(host)) {
    throw new Error("authMode 'local' is limited to loopback; use multiuser or a trusted-header gateway for network access");
  }

  const store = new Store(source.dbPath(initial), { migrate: initial.autoMigrate !== false });
  // Runs live in this process, so nothing from before it can still be waiting.
  store.chats.expireQuestions();
  if (store.migratedFrom !== null && store.migratedFrom < SCHEMA_VERSION) {
    log.info(`migrated database from schema ${store.migratedFrom} to ${SCHEMA_VERSION}`);
  }
  if (externalIdentity(initial.authMode)) applyAccessPolicy(store, initial);
  // Images attached before uploads were stripped of their metadata still went
  // to the model with it on every turn of their chat: cleaned once, here.
  if (!store.hasRun(PASS_IMAGE_METADATA)) {
    const cleaned = store.messages.rewriteImages(({ data }) => {
      const type = rasterType(data);
      return type ? stripMetadata(data, type) : null;
    });
    store.markRun(PASS_IMAGE_METADATA);
    if (cleaned) log.info(`removed metadata from ${cleaned} stored image(s)`);
  }

  // The embedding bundle loads now, so a problem with it stops startup with a
  // clear message instead of surfacing on the first search -- except under
  // 'auto', where a model that simply isn't installed means lexical.
  let resolved;
  try {
    const load = sourceOpts.embedder ? async () => sourceOpts.embedder! : loadEmbedder;
    resolved = await resolveRetrieval(initial.retrieval, defaultModelsDir(source.path()), load);
  } catch (err) { store.close(); throw err; }
  const { embedder } = resolved;
  if (resolved.fallback) log.warn(`retrieval: lexical only -- ${resolved.fallback}`);
  else if (embedder) log.info(`retrieval: ${resolved.mode} with ${embedder.spec?.repoId || initial.retrieval.model} (${embedder.dim} dims)`);


  /**
   * What every part of the server shares. `cfg` and `hub` are replaced, not
   * mutated, when settings are saved or files reload, so read them from here
   * at use time rather than holding on to them.
   */
  const app = {
    version: VERSION,
    source,
    store,
    retrieval: new Retrieval(store, { ...initial.retrieval, mode: resolved.mode as RetrievalMode }, embedder),
    cfg: initial,
    // Set by connectHub below, before the server listens.
    hub: null as unknown as McpHub,

    // Every UI/API change lands in config.json (source.save) and is audited:
    // who, which keys, the new values (none of these keys are secrets), and the
    // config fingerprint before and after, to line up with a git diff.
    saveConfig(patch, by) {
      const before = fingerprint(app.cfg, source.loadMcpServers());
      app.cfg = source.save(patch);
      if (['baseUrl', 'apiKey', 'connectors', 'models'].some((key) => key in patch)) forgetContextWindows();
      audit('config.changed', { by: by ?? 'local', keys: Object.keys(patch), values: redactSecrets(patch), before, after: fingerprint(app.cfg, source.loadMcpServers()) });
      return app.cfg;
    },
    /** Re-reads the config after something other than saveConfig wrote the file. */
    refreshConfig() {
      app.cfg = source.load();
      forgetContextWindows();
    },
    // `change` (action and server name, never a value) says what the assistant did.
    auditMcp: (by, before, change) => audit('mcp.changed', { by: by ?? 'local', ...(change ? { change } : {}), before, after: fingerprint(app.cfg, source.loadMcpServers()) }),

    /** What manage_mcp may do. It works on the file, not the live hub, so it sees what the next connect will. */
    mcpEdit: {
      locked: () => source.mcpLocked,
      servers() {
        try { return serversIn(source.readMcpFile()); }
        catch (err) { throw new Error(`${err.message}; ask the user to fix it before anything is changed`); }
      },
      save(servers, { by, change }) {
        const before = fingerprint(app.cfg, source.loadMcpServers());
        source.saveMcpFile(withServers(source.readMcpFile(), servers));
        app.auditMcp(by, before, change);
        // Noted now so the file watcher takes this write for our own. The
        // reconnect waits for the reply to finish (onRunIdle): swapping now
        // would close the servers the running turn is still calling.
        mcpText = source.readMcpFile();
        mcpDirty = true;
      },
      status: () => Object.fromEntries(app.hub.inventory(app.cfg.disabledTools).servers
        .map((s) => [s.name, { status: s.status, error: s.error, tools: s.tools.length }])),
      check: (spec) => missingCommand(spec)?.message ?? null
    },

    multiUser: () => hasAccounts(app.cfg.authMode),

    /**
     * The model a person's turns use. In a chat, the chat's own model (the one
     * its first turn ran on, or picked while it was open) while it is still
     * enabled and the role still allows it. Otherwise, tiers 1-2: the
     * configured model. Tier 3: their own pick if their role still allows it,
     * else their role's default, else the configured model if allowed, else
     * the first model their role allows. The latter is what new chats start on.
     */
    modelFor(userId, role, chat) {
      const { cfg } = app;
      // With a catalog, everything is an entry id; a provider id (as the
      // default `model` may be) is resolved to its entry.
      const known = (m: string | null | undefined) => (isClosed(cfg) ? findEntry(cfg, m)?.id : m);
      const fallback = known(cfg.model) || cfg.model;
      const pinned = known(chat?.model);
      if (!app.multiUser() || !userId) return pinned || fallback;
      const allowed = modelsFor(cfg, role);
      const ok = (m: string | null | undefined): m is string => Boolean(m && (allowed === '*' || allowed.includes(m)));
      if (ok(pinned)) return pinned;
      const pref = known(store.users.getPrefs(userId).model);
      if (ok(pref)) return pref;
      // A disabled entry is not known, so a role's parked default falls through.
      const roleDefault = known(roleSettingsFor(cfg, role).model);
      if (ok(roleDefault)) return roleDefault;
      if (ok(fallback)) return fallback;
      // Every model allowed and none set up yet: there is nothing to pick.
      if (allowed === '*') return fallback;
      // First of the role's models still enabled (a parked one never runs).
      return (allowed as string[]).map(known).find(Boolean) || fallback;
    },

    /** A person's own instructions, added after the system prompt, when an admin lets users set them. */
    instructionsFor(userId) {
      if (!userId || !app.multiUser()) return null;
      if (!customizeFor(app.cfg, store.users.get(userId)?.role).includes('instructions')) return null;
      return store.users.getPrefs(userId).instructions || null;
    },

    /** The tools a turn gets: what is switched on, minus manage_automation for
     * anyone whose role has no automations. */
    toolsFor: (features) => app.hub.activeTools(app.cfg.disabledTools)
      .filter((t) => features.has(FEATURE.AUTOMATIONS) || t.function.name !== MANAGE_AUTOMATION)
      .filter((t) => features.has(FEATURE.MCP) || t.function.name !== MANAGE_MCP)
      // Offered only while an image model is configured.
      .filter(t => enabledImageTool(app.cfg,t.function.name))
      .filter(t => t.function.name !== GENERATE_IMAGE || features.has(FEATURE.IMAGE_CREATE))
      .filter(t => t.function.name !== EDIT_IMAGE || (features.has(FEATURE.IMAGES) && features.has(FEATURE.IMAGE_EDIT))),

    /** A stored owner's features: null (tiers 1-2) is the one person. */
    ownerFeatures: (userId) => featuresFor(app.cfg, userId ? store.users.get(userId)?.role : null),

    /** The tools panel payload: inventory plus each tool's approval state. */
    toolsView() {
      const { cfg, hub } = app;
      const inv = hub.inventory(cfg.disabledTools);
      const mark = <T extends { name: string }>(t: T) => ({ ...t, approval: overrideFor(cfg, t.name) });
      return {
        // Built-ins never ask, so they carry no approval state to show.
        internal: inv.internal.filter((t) => enabledImageTool(cfg,t.name)),
        servers: inv.servers.map((s) => ({ ...s, tools: s.tools.map(mark) })),
        disabledTools: cfg.disabledTools || [],
        toolApproval: cfg.toolApproval
      };
    },

    configFor(auth) {
      const pub = source.public(app.cfg) satisfies ConfigReply;
      if (auth.features.has(FEATURE.SETTINGS) && auth.isAdmin) return pub;
      // The same fields less the admin-only ones: a subset of a ConfigReply, whose fields are all optional.
      const out = Object.fromEntries(Object.entries(pub).filter(([k]) => !ADMIN_ONLY_FIELDS.test(k) && !SECRET_KEYS.has(k))) as Partial<typeof pub>;
      // Everyone's email is in there; a person's own name reaches them through /api/auth/me.
      if (out.access?.displayNames) out.access = { ...out.access, displayNames: undefined };
      // Allowed to edit settings, but not to see where the deployment's keys point.
      if (auth.features.has(FEATURE.SETTINGS)) return out;
      return { ...out, readOnly: true };
    },

    /**
     * Follows a changed mcp.json: the hub reconnects the servers that changed
     * and leaves the rest alone. `also` names some to reconnect regardless.
     */
    applyServers(servers, also = []) {
      // Recorded now, not once connected: the file watcher fires 300 ms after
      // our own save, and a slow connect would make that echo look like an
      // outside edit and start a second round.
      mcpText = source.readMcpFile();
      // One at a time, so that two edits in a row land in the order they were made.
      const run = updating.then(async () => {
        if (!stopping) await app.hub.update(servers, also);
      });
      updating = run.catch(() => {});
      return run;
    },

    testServer: (name, spec, signal) => testServer(name, spec, {
      dataDir: source.dataDir(), secret: (server, key) => source.mcpSecret(server, key, { create: false }), signal
    }),

    onRunIdle: (chatId: string) => {
      app.scheduler.drain(chatId);
      // manage_mcp saved mcp.json during that run. Re-read the file rather than
      // reuse what it saved: someone may have edited it since.
      if (mcpDirty) {
        mcpDirty = false;
        app.applyServers(source.loadMcpServers()).catch((err) => log.error(`mcp reconnect failed: ${err.message}`));
      }
    }
  } satisfies Partial<App> as App;
  app.runs = createRuns(app);
  app.scheduler = createScheduler(app);
  const { retrieval, runs, scheduler } = app;

  // The built-in tools are ours, not an MCP server's, but the model should not
  // be able to tell: they are registered onto the same hub and called the same way.
  // What a per-user MCP server is told for one user. One person in a no-login
  // install; otherwise the approved owner's claim, or nothing (refused).
  const principal: Principal = (userId, claim) => {
    if (!app.multiUser()) return LOCAL_PRINCIPAL;
    return userId ? claimValue(store.users.get(userId), claim) : null;
  };
  const connectHub = async (servers: McpServers) =>
    (await new McpHub(servers, { principal, dataDir: source.dataDir(), secret: source.mcpSecret, onSiteIcons: (icons) => store.siteIcons.put(icons) }).connect())
      .registerLocal(expandToolDef(), (args, ctx) => callExpand(args, { ...ctx, store }), { readOnly: true })
      .registerLocal(documentToolDef(), (args, ctx) => callReadDocument(args, { ...ctx, store, retrieval }), { readOnly: true })
      .registerLocal(chatSearchToolDef(), (args, ctx) => callSearchChats(args, { ...ctx, store, retrieval }), { readOnly: true })
      // Changes nothing, so it never waits for approval; never alongside
      // other calls, so a question cannot race a write it is asking about.
      .registerLocal(askToolDef(), callAskUser, { readOnly: true, idempotent: false, executionMode: 'sequential' })
      .registerLocal(taskToolDef(), (args, ctx) => callManageTasks(args, {
        ...ctx, store, onChange: () => runs.get(ctx.chatId)?.emit({ type: EVENT.TASKS, tasks: store.chats.visibleTasks(ctx.chatId) })
      }), { executionMode: 'sequential' })
      // Image requests can transfer uploads to another provider. Their approval
      // is checked against the selected image model in the turn executor.
      .registerLocal(createFileToolDef(), (args, ctx) => callCreateFile(args, { ...ctx, store }), { idempotent: false })
      .registerLocal(generateImageToolDef(), (args, ctx) => ctx.imageRun?.call(GENERATE_IMAGE, args, ctx.signal, ctx.onModelImage) ?? 'Error: Image model unavailable.', { executionMode: 'sequential' })
      .registerLocal(editImageToolDef(), (args, ctx) => ctx.imageRun?.call(EDIT_IMAGE, args, ctx.signal, ctx.onModelImage) ?? 'Error: Image editing unavailable.', { executionMode: 'sequential' })
      // The assistant chat's reactions (runs.ts offers it only there).
      .registerLocal(reactToolDef(), (args, ctx) => callReact(args, {
        ...ctx, store, onReact: (seq, emoji) => runs.get(ctx.chatId)?.emit({ type: EVENT.REACTION, seq, by: 'assistant', emoji })
      }), { idempotent: false })
      // Makes and changes the person's own assistants: asks before anything but "list".
      .registerLocal(assistantToolDef(), (args, ctx) => callManageAssistant(args, {
        ...ctx, store, cfg: () => app.cfg, roleOf: (id) => (id ? store.users.get(id)?.role ?? null : null),
        isRunning: (chatId) => runs.isRunning(chatId),
        ownMemory: (id, assistant) => ownMemory(app.hub, id, assistant), forgetMemory: (id, assistant) => forgetOwnMemory(app.hub, id, assistant),
        automations: (id) => app.ownerFeatures(id).has(FEATURE.AUTOMATIONS),
        rearm: () => app.scheduler.arm()
      }), {
        readOnly: (args) => args?.action === 'list',
        gated: (args) => args?.action !== 'list',
        alwaysAsk: changesAccess,
        executionMode: 'sequential'
      })
      .registerLocal(automationToolDef(), (args, ctx) => {
        const out = manageAutomation(args, { ...ctx, store, triggerAutomation: scheduler.trigger });
        scheduler.arm();
        return out;
      }, {
        readOnly: args => args.action === 'list',
        alwaysAsk: args => args.action === 'delete',
        executionMode: 'sequential'
      })
      // Unlike the tools above it asks before anything but "list": a local
      // server is a command run on this machine, and mcp.json holds credentials.
      .registerLocal(mcpToolDef(), (args, ctx) => callManageMcp(args, { ...ctx, mcp: app.mcpEdit }), {
        readOnly: (args) => args?.action === 'list',
        gated: (args) => args?.action !== 'list',
        executionMode: 'sequential'
      });

  // The rows the config file declares follow it: at start, on reload, and every
  // minute, which is when an automation's owner may have got their account, or
  // its chat been deleted.
  let waitingFor = '';
  const followDeclared = () => {
    const { changed, waiting } = syncDeclared(store, app.cfg);
    if (waiting.join() !== waitingFor && waiting.length) log.warn(`automations waiting for their user's account: ${waiting.join(', ')}`);
    waitingFor = waiting.join();
    if (changed) scheduler.arm();
  };
  followDeclared();
  const declaredTimer = setInterval(() => {
    if (!app.cfg.automations.length) return;
    try { followDeclared(); } catch (err) { log.error(`could not apply the config's automations: ${err.message}`); }
  }, 60_000);
  declaredTimer.unref();

  app.hub = await connectHub(source.loadMcpServers());
  // What mcp.json said when the hub was last (re)built, so a reload can tell
  // a real edit from the echo of the UI's own save.
  let mcpText = source.readMcpFile();
  // Set when manage_mcp has saved mcp.json and the hub still has to follow.
  let mcpDirty = false;
  // The hub's update in progress, if any, and whether shutdown has begun.
  let updating = Promise.resolve();
  let stopping = false;
  const serversOf = (text: string): McpServers => { try { const p = JSON.parse(text); return p.mcpServers || p; } catch { return {}; } };

  log.info(`config: ${source.path() || '(in code, no file)'}`);
  log.info(`keys:   ${source.secretsPath() || '(in memory)'}`);
  log.info(`mcp:    ${source.mcpPath() || '(in code)'}`);
  log.info(`db:     ${source.dbPath(app.cfg)}`);
  const via = effectiveConfig(app.cfg).baseUrl;
  log.info(`model:  ${app.cfg.model ? `${app.cfg.model} via ${via || '(no endpoint)'}` : 'none yet: add a connector and its models in Settings'}`);
  log.info(`tools:  ${app.hub.tools.length} from ${app.hub.clients.size} MCP server(s)`);
  // Repeated after the banner, grouped, so it is the last thing a first run shows.
  const offFor = Map.groupBy(app.hub.install, ([, need]) => need.url);
  for (const [url, entries] of offFor) {
    log.warn(`${entries.map(([name]) => name).join(', ')} off until ${entries[0][1].name} is installed: ${url}`);
  }
  log.info(`policy: ${fingerprint(app.cfg, source.loadMcpServers())} (fingerprint)`);
  if (!pageBuilt()) log.warn('page:   not built, the API alone is up: run `npm run build:web` (or `npm run dev:web` for development)');

  const othersMayReach = () => !LOOPBACK_BINDS.includes(host) || app.cfg.trustedProxyCidrs.length > 0;
  const setupCodeRequired = () => othersMayReach() && !setupCodeOff();
  const unclaimed = app.cfg.authMode === 'multiuser' && othersMayReach() && !store.users.localCount();
  if (unclaimed && setupCodeRequired()) ensureSetupCode(source.dbPath(initial));
  const routes = routeTable(app, setupCodeRequired);

  const server = createServer(async (req, res) => {
    try {
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
      const url = new URL(req.url || '/', 'http://x');
      const { pathname } = url;
      if (pathname.startsWith('/api/')) res.setHeader('cache-control', 'no-store');
      if (badHost(req, app.cfg)) {
        audit('request.bad_host_rejected', { host: String(req.headers.host).slice(0, 100), path: pathname });
        return json(res, 403, { error: 'unknown host' });
      }
      if (crossSite(req, app.cfg)) {
        audit('request.cross_site_rejected', { method: req.method, path: pathname });
        return json(res, 403, { error: 'cross-site request refused' });
      }
      // Probes for orchestrators: no auth, nothing sensitive. /healthz says
      // the process answers; /readyz that it can serve (database reachable),
      // and which build and config it serves.
      if (req.method === 'GET' && pathname === '/healthz') return json(res, 200, { ok: true });
      if (req.method === 'GET' && pathname === '/readyz') {
        let dbOk = false;
        try { dbOk = store.ping(); } catch { /* not ready */ }
        return json(res, dbOk ? 200 : 503, { ready: dbOk, version: VERSION, fingerprint: fingerprint(app.cfg, source.loadMcpServers()) });
      }
      const auth = resolveAuth(req, pathname, app.cfg, store);
      if (auth.notFound) return json(res, 404, { error: 'not found' });
      if (auth.unauthorized) return json(res, 401, { error: 'unauthorized' });
      if (auth.disabled) return json(res, 403, { error: 'disabled' });
      if (auth.pending) return json(res, 403, { error: 'pending_approval' });

      if (!pathname.startsWith('/api/')) return serveStatic(req, res);
      for (const route of routes) {
        if (route.method !== req.method) continue;
        const match = route.path.exec(pathname);
        if (!match) continue;
        const ctx = { req, res, url, params: match.slice(1) };
        if (!route.feature) return await route.handle({ ...ctx, auth });
        if (!auth.features.has(route.feature) || !isSignedIn(auth)) return json(res, 403, { error: 'feature_disabled', feature: route.feature });
        return await route.handle({ ...ctx, auth });
      }
      return json(res, 404, { error: 'not found' });
    } catch (err) {
      if (err instanceof HttpError && err.status === 413) req.resume?.();
      const status = err instanceof HttpError ? err.status : err instanceof LockedError ? 409 : err instanceof ConfigError ? 400 : 500;
      if (status === 500) {
        const requestId = randomUUID();
        const stack = err instanceof Error ? err.stack?.split('\n').filter((line: string) => /^    at /.test(line)).slice(0, 5) : undefined;
        log.error(`request ${requestId} failed (${req.method}): ${stack?.map((line: string) => line.trim()).join(' | ') || 'no stack'}`);
        if (!res.headersSent) json(res, status, { error: 'Internal server error', requestId });
        else res.end();
      } else if (!res.headersSent) json(res, status, { error: err.message });
      else res.end();
    }
  }) as TinyServer;

  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  scheduler.arm();
  const originOf = (name: string) => `http://${name.includes(':') ? `[${name}]` : name}:${(server.address() as AddressInfo).port}`;
  log.info(originOf(host));
  if (unclaimed) {
    // "Every address" is not one a browser can open; this machine's own is.
    const local = originOf(['0.0.0.0', '::'].includes(host) ? '127.0.0.1' : host);
    if (setupCodeRequired()) log.info(setupNotice(local, source.dbPath(initial)));
    else log.warn(`No administrator yet, and TINYWEBUI_SETUP_CODE is off: the first person to open ${local} becomes the administrator.`);
  }
  // Anything stored before dense retrieval was on (or under another model)
  // is embedded in the background; document queries fill in on demand too.
  retrieval.backfill((msg) => log.info(`retrieval: ${msg}`))
    .catch((err) => log.error(`retrieval backfill failed: ${err.message}`));

  /**
   * Re-reads config.json and mcp.json after a hand or agent edit. All or
   * nothing: a file that fails to parse or validate is reported and the
   * running config stays exactly as it was. tinywebui.config.js is code and
   * is only read at startup, as is authMode (switching it live would strand
   * sessions and half the auth state).
   */
  async function reloadFromFiles(reason: string) {
    let next: Config, servers: McpServers, text: string;
    try {
      next = source.load();
      text = source.readMcpFile();
      const parsed = JSON.parse(text);
      servers = parsed.mcpServers || parsed;
      for (const [name, spec] of Object.entries(servers)) {
        if (!spec || (!spec.command && !spec.url)) throw new Error(`mcp server "${name}" needs either "command" or "url"`);
      }
      const identity = serversIdentityProblems(servers);
      if (identity.length) throw new Error(identity.join('; '));
    } catch (err) {
      log.warn(`reload rejected (${reason}): ${err.message}`);
      audit('config.reload_rejected', { reason, problems: [err.message] });
      return false;
    }
    const problems = configProblems(next);
    if (!problems.length) problems.push(...themeFileProblems(next.themes, source.dataDir()));
    if (next.authMode !== app.cfg.authMode) problems.push('authMode changes need a restart');
    if (JSON.stringify(next.retrieval) !== JSON.stringify(app.cfg.retrieval)) problems.push('retrieval changes need a restart');
    if (problems.length) {
      log.warn(`reload rejected (${reason}):\n  ${problems.join('\n  ')}`);
      audit('config.reload_rejected', { reason, problems });
      return false;
    }
    const before = fingerprint(app.cfg, serversOf(mcpText));
    const after = fingerprint(next, servers);
    const mcpChanged = text !== mcpText;
    if (before === after && !mcpChanged) return true; // our own write, or a no-op save
    app.cfg = next;
    forgetContextWindows();
    if (externalIdentity(next.authMode)) applyAccessPolicy(store, next);
    followDeclared();
    if (mcpChanged) await app.applyServers(servers);
    scheduler.arm();
    log.info(`reloaded (${reason}): policy ${after}`);
    audit('config.reloaded', { reason, before, after, mcpChanged });
    return true;
  }

  // Editors often replace a file rather than write into it, which a watch on
  // the file itself would lose; watching the folder catches both.
  const watchers: FSWatcher[] = [];
  let reloadTimer: NodeJS.Timeout | undefined;
  const scheduleReload = (reason: string) => {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => { reloadFromFiles(reason).catch((err) => log.error(`reload failed: ${err.message}`)); }, 300);
    reloadTimer.unref?.();
  };
  if (sourceOpts.watch !== false) {
    const targets = [source.path(), source.mcpPath()].filter((t): t is string => Boolean(t));
    for (const folder of new Set(targets.map((t) => dirname(t)))) {
      if (!existsSync(folder)) continue;
      const names = new Set(targets.filter((t) => dirname(t) === folder).map((t) => t.slice(folder.length + 1)));
      try {
        const w = watch(folder, (_, name) => { if (name && names.has(String(name))) scheduleReload('file changed'); });
        w.unref?.();
        watchers.push(w);
      } catch (err) { log.error(`cannot watch ${folder}: ${err.message}`); }
    }
  }
  // SIGHUP means two things. Sent on purpose (kill -HUP, `docker compose kill
  // -s HUP`) it asks for a reload. Sent because the terminal or WSL session the
  // server was started from went away, it means stop: taken as a reload, the
  // server lived on unseen, and the page it served came back after it was
  // "stopped". A hangup takes the parent shell with it, a deliberate one leaves
  // it, so after a moment for the shell to go, the parent tells them apart.
  const parentAtStart = process.ppid;
  const onHup = () => {
    setTimeout(() => {
      if (process.ppid !== parentAtStart) stopOn('SIGHUP');
      else scheduleReload('SIGHUP');
    }, 300).unref();
  };
  process.on('SIGHUP', onHup);
  server.reload = reloadFromFiles;

  // Real teardown, reused two ways: on SIGINT/SIGTERM it exits the process, and
  // as `server.shutdown()` it does not -- which is what a test harness needs.
  const shutdown = async () => {
    // New connections stop first, so nothing is served from a database being closed below.
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeIdleConnections();
    scheduler.stop();
    clearInterval(declaredTimer);
    clearTimeout(reloadTimer);
    for (const w of watchers) w.close();
    process.off('SIGHUP', onHup);
    // An update still connecting would otherwise finish after this and leave
    // its servers running.
    stopping = true;
    await updating;
    await app.hub.close();
    await Promise.allSettled([...retrieval.pending.values()]);
    embedder?.close?.();
    store.close();
    // An open stream (a page watching a chat) would hold the close forever.
    server.closeAllConnections();
    await closed;
  };
  // Said out loud so a log that ends here reads as a stop someone asked for, not a crash.
  const stopOn = (signal: NodeJS.Signals) => {
    log.info(`stopping (${signal})`);
    shutdown().then(() => process.exit(0));
  };
  process.on('SIGINT', () => stopOn('SIGINT'));
  process.on('SIGTERM', () => stopOn('SIGTERM'));

  server.shutdown = shutdown;
  return server;
}
