import { IMAGE_APIS, type ImageGenerationConfig } from '../../shared/image_models.ts';
import { catalogProblems } from './image_models.ts';
import type { AssistantWorkspaceDefaults } from '../../shared/assistant.ts';
import { readFileSync, existsSync, writeFileSync, chmodSync, renameSync, rmSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { FILE_ONLY, mergeAccess, keyClass, validateConfig, type AccessConfig } from '../access/policy.ts';
import { modelProblems, connectorProblems, labelFor, flattenCatalog, nestCatalog, hasEndpoint, defaultModel, REASONING_REPLAY, type Connector, type ModelEntry } from './models.ts';
import { declaredProblems, type DeclaredAssistant, type DeclaredAutomation, type DeclaredTheme } from './declared.ts';
import { logger } from '../log.ts';
import type { CacheMode, ExtraBody, ReasoningReplay, ThinkingLevel, ThinkingSend } from '../harness/types.ts';
import { AUTH_MODES, CACHE_MODES, CACHE_TTLS, TOOL_APPROVALS, hasAccounts, type CacheTtl, type ToolApproval } from '../../shared/settings.ts';
import { applySecrets, extractSecrets, mergeSecrets, refProblems, takeSecrets, type Secrets } from './secrets.ts';
import { serversIdentityProblems, type IdentitySpec } from '../access/mcp_identity.ts';
import { serveProblems, type ServeSpec } from '../mcp_serve.ts';
import { hiddenToolsProblems } from '../mcp_hidden.ts';
import { TINYCONTEXT, TINYSEARCH, SHOWN } from './bundled.ts';

export type { AuthMode } from '../../shared/settings.ts';
import type { AuthMode } from '../../shared/settings.ts';
export type { ToolApproval };
export type RetrievalMode = 'auto' | 'lexical' | 'dense' | 'hybrid';

export interface RetrievalConfig {
  mode: RetrievalMode;
  model: string;
  modelDir: string;
  modelSha256: string;
  denseWeight: number;
  rrfK: number;
  queryPrefix: string;
  documentPrefix: string;
  passageSize: number;
  passageOverlap: number;
  chunkOverlap: number;
}

export { IMAGE_APIS, type ImageGenerationConfig };

/**
 * A loaded configuration. Every key but `access` has a default in DEFAULTS
 * below, which is typed against this, and `tinywebui schema` builds
 * docs/config.schema.json from DEFAULTS -- so this, the defaults and the
 * schema name the same keys. What each one does is commented at its default.
 */
export interface Config {
  baseUrl: string;
  apiKey: string;
  model: string;
  models: ModelEntry[];
  connectors: Connector[];
  systemPrompt: string;
  temperature: number | null;
  maxTokens: number | null;
  maxToolRounds: number;
  askUserTimeoutSeconds: number;
  extraBody: ExtraBody;
  cache: boolean;
  cacheMode: CacheMode;
  cacheTtl: CacheTtl;
  reasoningReplay: ReasoningReplay;
  dbPath: string;
  compactThreshold: number;
  keepTurns: number;
  compactMinSaved: number;
  maxInlineChars: number;
  maxTurnChars: number;
  maxHistoryTokens: number;
  llmCompaction: boolean;
  autoTitle: boolean;
  progressUpdates: boolean;
  compactionMaxTokens: number;
  timezone: string;
  theme: string;
  themes: DeclaredTheme[];
  assistants: DeclaredAssistant[];
  automations: DeclaredAutomation[];
  toolApproval: ToolApproval;
  confirmTools: string[];
  autoApproveTools: string[];
  expandCharBudget: number;
  disabledTools: string[];
  assistantEnabled: boolean;
  assistantDefaults: AssistantWorkspaceDefaults;
  assistantModel: string;
  assistantPrompt: string;
  assistantReplyPass: boolean;
  assistantNoEmDashes: boolean;
  assistantScreenshots: boolean;
  assistantCheckIn: string;
  chatSearchAssistants: boolean;
  authMode: AuthMode;
  authPassword: string;
  sessionSecret: string;
  googleClientId: string;
  googleClientSecret: string;
  googleRedirectUri: string;
  adminEmails: string[];
  sessionTtlDays: number;
  trustedProxyCidrs: string[];
  trustedUserIdHeader: string;
  trustedEmailHeader: string;
  trustedNameHeader: string;
  trustedRoleHeader: string;
  oidcIssuer: string;
  oidcClientId: string;
  oidcClientSecret: string;
  oidcRedirectUri: string;
  oidcScopes: string;
  oidcProviderName: string;
  oidcIdClaim: string;
  oidcEmailClaim: string;
  oidcNameClaim: string;
  oidcGroupsClaim: string;
  oidcRoleGroups: Record<string, string[]>;
  oidcAllowedGroups: string[];
  logoutUrl: string;
  allowedOrigins: string[];
  allowedHosts: string[];
  autoMigrate: boolean;
  frozen: boolean;
  retrieval: RetrievalConfig;
  imageGeneration: ImageGenerationConfig;
  access?: AccessConfig;
  // Per turn, never from a file: what the turn's model and the person chose
  // (thinkingFor in models.ts). Not in DEFAULTS, so a file that sets them is refused.
  thinkingLevel?: ThinkingLevel | null;
  thinkingSend?: ThinkingSend;
  thinkingValue?: string | null;
  /** Per turn too: whether the turn's model takes pictures (takesImages), so tools' pictures may reach it. */
  images?: boolean;
}

/** An MCP server as mcp.json declares it: a command to spawn (stdio) or a URL (http). */
export interface McpServerSpec {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  transport?: 'http' | 'sse';
  /** Per-user connections with this header set to the user (see access/mcp_identity.ts). */
  identity?: IdentitySpec;
  /** Start `command` as a local HTTP server instead of over stdio (see mcp_serve.ts). */
  serve?: ServeSpec;
  /** The admin's word that this server's site icons may be shown to everyone (see siteIconsTrusted in mcp.ts). */
  siteIcons?: boolean;
  /** This server holds long-term memories, so an assistant without memory is not given it (see isMemoryServer in bundled.ts). */
  memory?: boolean;
  disabled?: boolean;
  /** This server's tools never offered, by the server's own names (see mcp_hidden.ts). */
  hiddenTools?: string[];
  [key: string]: unknown;
}
export type McpServers = Record<string, McpServerSpec>;

/** What start() and createConfigSource() take; see tinywebui.config.js in --help. */
export interface ConfigOptions {
  config?: Partial<Config>;
  configFile?: string | false;
  mcpFile?: string;
  /** Where keys live; default tinywebui.secrets.json beside the config. */
  secretsFile?: string;
  mcpServers?: McpServers | null;
  dbPath?: string;
}

const log = logger('config');

/**
 * Replaces a file whole or not at all: written beside it, then renamed over
 * it, so a crash or a full disk mid-write leaves the old file rather than half
 * a new one (a truncated config would stop the server from starting). Owner
 * only (0600), like every file here that can hold a key.
 */
export function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

const CONFIG_FILE = process.env.TINYWEBUI_CONFIG
  ? resolve(process.env.TINYWEBUI_CONFIG)
  : resolve(process.cwd(), 'tinywebui.config.json');

// MCP wiring lives in its own Claude-Desktop-shaped file, next to the config.
const MCP_FILE = process.env.TINYWEBUI_MCP
  ? resolve(process.env.TINYWEBUI_MCP)
  : resolve(dirname(CONFIG_FILE), 'mcp.json');

// Keys and the session secret: kept out of the config file (see secrets.ts).
const SECRETS_FILE = process.env.TINYWEBUI_SECRETS
  ? resolve(process.env.TINYWEBUI_SECRETS)
  : resolve(dirname(CONFIG_FILE), 'tinywebui.secrets.json');

export const DEFAULTS: Omit<Config, 'access'> = {
  // The endpoint of a model that names no connector. Unset: there is none,
  // and a fresh instance is set up by adding a connector, then its models.
  // Code and the environment ($TINYWEBUI_BASE_URL) may still set one.
  baseUrl: '',
  apiKey: '',
  // The default model: a catalog id, or with an empty catalog any model id.
  model: '',
  // The model catalog (see server/config/models.js). Empty everywhere: any model
  // id goes. Listed: only these can be picked, `model` names one by id, and
  // people see each entry's label. An entry may set its own prompt, sampling
  // and caching; the top-level values below are what it inherits.
  models: [],
  // Named endpoints, each with its own baseUrl, optional apiKey and `models` list.
  connectors: [],
  systemPrompt: [
    'You are a direct, technically precise assistant.',
    '',
    'Answer the question that was asked. Lead with the answer, then the reasoning that',
    'changes what the reader does -- no preamble, no restating the question, no summary',
    'of what you just said. Match length to the question: a one-line question gets a',
    'one-line answer; only go long when the task itself has that much surface area.',
    '',
    'Use the tools available to you rather than guessing or asking the user for something',
    'a tool can tell you. Call a tool immediately when it can resolve the question --',
    'don\'t ask permission to look something up or run a read-only check. If a tool',
    'fails, say what failed and what you did instead, rather than silently retrying',
    'or inventing a plausible-looking result. If you still need to call a tool, make',
    'the call on its own and hold your answer until the result is back -- writing the',
    'full answer in the same reply as a pending tool call forces a wasted extra round',
    'just to say there is nothing left to add.',
    '',
    'Say plainly when you are unsure or when something is outside what you can verify.',
    'Never invent APIs, flags, file paths, figures or citations.',
    '',
    'Use markdown only where it earns its keep: code in fenced blocks with a language',
    'tag, tables for genuinely tabular data, lists for genuinely parallel items. Don\'t',
    'reach for headers, bold, or bullets to dress up a short answer that reads fine as',
    'plain sentences.'
  ].join('\n'),
  // null = let the provider decide. Setting max_tokens in particular silently
  // truncates on models that would happily write more.
  temperature: null,
  maxTokens: null,
  // How many rounds of tool calls one message may trigger before the loop is
  // cut off. Raise it for deep research, lower it to cap spend per message.
  maxToolRounds: 12,
  // How long an ask_user question waits for an answer before the run carries
  // on without one, on the model's own assumptions. 0 waits until the user
  // answers or stops the run.
  askUserTimeoutSeconds: 120,
  // Merged into every completion request. Gateway-specific knobs live here.
  // TinyWebUI adds OpenRouter session_id automatically; setting provider.order
  // yourself takes precedence over sticky routing, so only pin providers when
  // you deliberately want that behavior.
  extraBody: {},
  // Prompt caching is on by default, and for most backends -- including every
  // local runtime -- that means nothing more than a stable request prefix,
  // which costs nothing and needs no provider support.
  cache: true,
  // Which cache dialect to speak. 'auto' infers it from the endpoint and model
  // and is right for OpenRouter and for anything local; set it explicitly when
  // you are on a gateway TinyWebUI has not been taught about.
  //   'auto'     infer (default)
  //   'implicit' stable prefix only, no cache fields on the wire
  //   'explicit' Anthropic-style cache_control breakpoints in message content
  //   'rolling'  OpenRouter top-level automatic cache_control
  //   'off'      no cache shaping at all
  cacheMode: 'auto',
  // Anthropic cache writes default to five minutes. One hour costs more to write
  // but is useful for research chats with pauses between turns.
  cacheTtl: '5m',
  // Which reasoning past assistant turns send back: 'auto' picks per endpoint
  // (OpenRouter and Anthropic-style: reasoning_details; api.deepseek.com:
  // reasoning_content on tool-call turns; anything else: none).
  reasoningReplay: 'auto',
  // Where conversations live. Tool output is kept whole here and only the
  // compacted form goes on the wire, so this file grows faster than the window.
  dbPath: '',
  // Context compaction. Once the conversation history (system prompt and tool
  // definitions excluded) crosses `compactThreshold` tokens, tool results older
  // than the last `keepTurns` user messages are demoted to stubs -- once, and
  // then frozen, so the cost is a single cache miss rather than a rewritten
  // prefix on every turn. Set the threshold to 0 to disable. On a model whose
  // context window is known it starts sooner if the window needs it
  // (fitToWindow in chat/compact.ts).
  compactThreshold: 60000,
  keepTurns: 2,
  // An epoch is a full cache miss, so it only happens when stubbing would
  // remove at least this many characters from the window.
  compactMinSaved: 20000,
  // A single result larger than this is stubbed for every LATER turn the
  // moment it arrives; the turn that fetched it still reads it whole. High
  // enough that an ordinary page or search result stays readable for a
  // follow-up question without an expand_context round.
  maxInlineChars: 30000,
  // Hard cap: a result larger than this is stubbed even for the turn that
  // fetched it, since it would otherwise be resent in full on every remaining
  // round and can blow the window on its own.
  maxTurnChars: 120000,
  // Hard window. If the history is still larger than this many tokens after
  // compaction -- a long plain-text chat, where there is nothing to stub --
  // the oldest turns stop being sent (they stay in the transcript), cutting
  // back to half this size so it moves rarely. 0 disables it. On a model whose
  // context window is known, the limit is never past what the window holds,
  // even at 0: past the window the request is refused anyway.
  maxHistoryTokens: 100000,
  // When that window drops turns, summarise them with the chat's model first
  // and give the model the summary in their place. Off: they are just dropped.
  llmCompaction: true,
  // Name a new chat with the chat's model after its opening exchange.
  autoTitle: true,
  // What the model says between its tool calls, shown as the turn runs: the
  // prose stays in the chat between folded runs of work (a message of its own
  // in an assistant thread), and the model is asked for a short line every
  // few rounds of a long task. Off: all of it folds into the turn's work row.
  progressUpdates: false,
  // Output cap for that summary request. Reasoning models spend part of it
  // thinking before they write, and a reply cut off by the cap is rejected,
  // so this is headroom; the prompt itself asks for a short summary.
  compactionMaxTokens: 8192,
  // IANA zone the model is told the date in (and uses for automations). Empty
  // means the server's own zone.
  timezone: '',
  // The theme everyone sees unless their role may pick their own
  // (access.customize 'theme'): '' for the plain look, a built-in's id from
  // web/public/themes/manifest.json, or the id of a theme imported for everyone
  // or declared in `themes`.
  theme: '',
  // Declared here rather than made in the page (see config/declared.ts): the
  // file owns them, so the page shows them and cannot change them.
  //   themes       [{ id, name, file }]: a CSS file beside this one, for everyone
  //   assistants   [{ id, name, prompt, ... }]: an assistant file's fields, shared
  //   automations  [{ id, name, prompt, cron, timezone?, enabled?, user? }]:
  //                each posts into a chat of its own; `user` (an email or a
  //                gateway user id) says whose it is, once there are accounts
  themes: [],
  assistants: [],
  automations: [],
  // Which tool calls wait for the user (see server/config/approval.js).
  //   'writes'  ask before any call not declared read-only (default)
  //   'all'     ask before every call
  //   'off'     never ask
  // Scheduled runs have no one to ask, so a call that would ask is refused.
  toolApproval: 'writes',
  // Per-tool overrides, by flat name: always ask / never ask.
  confirmTools: [],
  autoApproveTools: [],
  // Cap on what one expand_context call may return.
  expandCharBudget: 8000,
  // Flat tool names switched off from the settings panel -- built-in or an
  // MCP server's, named exactly as buildBody sends them. Filtered out of what
  // is offered to the model; a server can still be reached by name, so this
  // is a per-tool block, not a substitute for disabling the whole server.
  disabledTools: [],
  // Assistants: personas each person talks to in a messenger-style thread of
  // their own (server/assistant/, the assistants table). Off hides them all
  // from everyone and pauses their check-ins; the threads are kept.
  assistantEnabled: true,
  assistantDefaults: {},
  // The keys below are the workspace's defaults: an assistant follows each
  // one wherever its own definition leaves that setting out.
  // The model an assistant answers with: a catalog id, or '' for the model
  // the person has picked, as in any chat.
  assistantModel: '',
  // Tiny's persona, added to the system prompt in its threads. '' uses the
  // built-in one (DEFAULT_ASSISTANT_PROMPT in shared/assistant.ts). Other
  // assistants carry their own prompt.
  assistantPrompt: '',
  // After a turn that worked (tools, a long draft), one more request without
  // tools turns the report into a short text message. Off: the draft stands.
  assistantReplyPass: true,
  // An assistant's text never carries an em dash: one between words becomes a comma.
  assistantNoEmDashes: true,
  // Pictures of the page as an assistant browses, when the browser sends them
  // (TinySearch with browser_screenshots on). Shown, never sent to the model.
  assistantScreenshots: true,
  // A new thread with Tiny gets a daily check-in at this time (HH:MM, in the
  // person's timezone), as an ordinary automation. '' makes none. Other
  // assistants inherit assistantDefaults.checkIn unless they set their own.
  assistantCheckIn: '09:00',
  // Whether an ordinary chat's search_chats may also find conversations with
  // assistants, where the assistant allows it (`searchable`). Each assistant's
  // own search is set in its definition (`chatSearch`).
  chatSearchAssistants: false,
  //   'local'          explicit local-only use without login
  //   'multiuser'      local accounts: first signup is admin; later signups
  //                    require an invitation from an admin
  //   'trusted-header' many users: an upstream gateway (Cloudflare Access,
  //                    oauth2-proxy, Authelia, ...) signs people in with
  //                    Google, Apple, SSO etc. and passes identity headers
  authMode: 'multiuser',
  // Kept only so old password configurations can be rejected rather than
  // silently opened without login after upgrading.
  authPassword: '',
  // Signs session cookies. Auto-generated on first run when auth is enabled
  // and this is empty; never sent to the frontend.
  sessionSecret: '',
  // Reserved for a future native OAuth login; local multi-user accounts use
  // email and password today.
  googleClientId: '',
  googleClientSecret: '',
  googleRedirectUri: '',
  // Emails auto-approved as admin the first time they sign in -- how the
  // first admin account is bootstrapped.
  adminEmails: [],
  sessionTtlDays: 30,
  // Level 'trusted-header': an upstream gateway (Cloudflare Access, oauth2-
  // proxy, ...) authenticates and injects identity headers on every request.
  // Headers are believed only from peers inside trustedProxyCidrs; startup
  // refuses an empty list. Users are provisioned on first sight.
  trustedProxyCidrs: [],
  trustedUserIdHeader: 'x-tinysuite-user-id',
  trustedEmailHeader: 'x-tinysuite-email',
  trustedNameHeader: 'x-tinysuite-name',
  trustedRoleHeader: 'x-tinysuite-role',
  // Level 'oidc': TinyWebUI signs people in itself against an OpenID Connect
  // provider (Authentik, Keycloak, Authelia, Zitadel, ...): authorization
  // code with PKCE, the ID token checked against the provider's keys. The
  // id claim is the external id, as the identity header is behind a gateway,
  // so bootstrapAdmins, access.users and newUsers work the same.
  oidcIssuer: '',
  oidcClientId: '',
  // Optional: a public client signs in with PKCE alone. A secret, so kept in
  // the secrets file or given as a ${NAME} reference.
  oidcClientSecret: '',
  // This app's callback as registered with the provider, ending in
  // /api/auth/oidc/callback. Never guessed from a request's Host header.
  oidcRedirectUri: '',
  oidcScopes: 'openid email profile',
  // The sign-in button's "Sign in with ..."; blank: "your provider".
  oidcProviderName: '',
  // Claims may be dotted paths (Keycloak's realm_access.roles).
  oidcIdClaim: 'sub',
  oidcEmailClaim: 'email',
  oidcNameClaim: 'name',
  oidcGroupsClaim: 'groups',
  // Role -> the provider groups that give it; the first role listed that
  // matches wins, and someone in none of them is a 'user'. When set, groups
  // decide the role at every sign-in; when empty, roles are set here. A role
  // pinned in access.users outranks both.
  oidcRoleGroups: {},
  // When set, only members of one of these groups may sign in at all.
  oidcAllowedGroups: [],
  // Where "log out" sends the browser (e.g. the Access logout URL).
  logoutUrl: '',
  // Extra origins allowed to send state-changing requests (e.g. an admin
  // tool on another host). The page's own origin is always allowed.
  allowedOrigins: [],
  // Extra Host names answered when authMode is 'local' (e.g. a LAN name for a
  // local-only install). Loopback names are always allowed.
  allowedHosts: [],
  // false: refuse to start on a database that needs migrating; run
  // `tinywebui migrate` as its own deployment step instead.
  autoMigrate: true,
  // true: nothing in the control plane can change from the UI or API --
  // settings, tools, MCP servers. Change the files and reload instead.
  frozen: false,
  // read_document and search_chats ranking. 'lexical' is SQLite FTS5 BM25 and
  // needs nothing extra. 'dense' and 'hybrid' use a local ONNX embedding
  // bundle (fetched by `npm start` / `tinywebui models ensure`, or baked into
  // the Docker image -- never by the server) and the onnxruntime-node +
  // @huggingface/tokenizers optional dependencies. 'auto' is hybrid when both
  // are there and lexical, with a warning, when they are not.
  // Preserve the single-model form. The catalog form also supports references and edits.
  // Off while `model` is empty. `connector` names the endpoint (one of
  // `connectors`; empty: the top-level baseUrl/apiKey). `api` is how that
  // endpoint makes images: 'images' is the OpenAI-style /images/generations,
  // 'chat' is chat completions with image output (OpenRouter and similar).
  imageGeneration: {
    model: '',                // the provider's image model id, e.g. 'gpt-image-1'; empty: off
    connector: '',
    api: 'images',            // images | chat
    size: ''                  // e.g. '1024x1024'; empty: the provider's default
  },
  retrieval: {
    mode: 'auto',             // auto | lexical | dense | hybrid
    model: 'fast',            // fast | balanced | quality (TinySearch's presets) | multilingual, or a name with modelDir
    modelDir: '',             // bundle folder; default models/<preset> next to the config
    modelSha256: '',          // pin model.onnx; startup refuses a different file
    denseWeight: 0.5,         // hybrid: dense share of the fused ranking, BM25 gets the rest
    rrfK: 60,
    queryPrefix: '',          // e.g. bge: 'Represent this sentence for searching relevant passages: '
    documentPrefix: '',
    // Small-to-big: PASSAGES are what read_document returns (every mode);
    // CHUNKS are what gets embedded -- as long as the model reads (256
    // tokens for fast, 512 for bge), so only their overlap is set here.
    passageSize: 1800,        // characters per passage
    passageOverlap: 200,      // characters shared by neighbouring passages
    chunkOverlap: 32,         // tokens shared by neighbouring chunks
  },
};

// What an install with no mcp.json starts with: the TinySuite servers, which
// uv fetches and launches on first use. Any mcp.json, even an empty one,
// replaces them, so removing them is one save in the MCP panel. Their data,
// models and config live under TinyWebUI's own folder, and their management
// pages are on; TinySearch still records no activity unless that is turned
// on too.
//
// With sign-in (multiuser, trusted-header) they are started over HTTP in
// their own multi-user modes -- TinyContext's hosted tenancy, TinySearch's
// trusted identity -- so each person has their own memories and history,
// and TinyWebUI proves each call with a fresh proxy token (mcp_serve.ts).
// With no sign-in (local) there is one person, and stdio is enough.
//
// The packages and their version floors are in bundled.ts, with isBundled(),
// which tells these servers apart on the MCP page.
export function defaultMcpServers(authMode: AuthMode): McpServers {
  const data = (...parts: string[]) => ['${TINYWEBUI_DATA_DIR}', 'mcp', ...parts].join('/');
  const uvx = (from: string, cmd: string) => ({ command: 'uvx', args: ['--python', '3.12', '--from', from, cmd] });
  const searchEnv = {
    TINYSEARCH_MANAGEMENT: 'on',
    TINYSEARCH_CONFIG_PATH: data('tinysearch', 'tinysearch_config.json'),
    TINYSEARCH_MODELS_DIR: data('tinysearch', 'models'),
    TINYSEARCH_ACTIVITY_DB: data('tinysearch', 'activity.db'),
    // Screenshots and site icons, for the page and never the model (bundled.ts).
    ...SHOWN
  };
  const contextEnv = {
    TINYCONTEXT_MANAGEMENT: 'on',
    TINYCONTEXT_CONFIG_PATH: data('tinycontext', 'context_config.json'),
    TINYCONTEXT_MODELS_DIR: data('tinycontext', 'models'),
    TINYCONTEXT_MEMORY_DB_PATH: data('tinycontext', 'memories.db')
  };
  if (authMode === 'local') {
    return {
      tinysearch: { ...uvx(TINYSEARCH, 'tinysearch'), env: searchEnv },
      tinycontext: { ...uvx(TINYCONTEXT, 'tinycontext'), env: contextEnv }
    };
  }
  return {
    tinysearch: {
      ...uvx(TINYSEARCH, 'tinysearch'),
      env: { ...searchEnv, TINYSEARCH_TRUSTED_USER_HEADER: 'X-TinySearch-User-Id', TINYSEARCH_TRUSTED_PROXY_CIDRS: '127.0.0.1/32' },
      serve: { proxyToken: { env: 'TINYSEARCH_TRUSTED_PROXY_TOKEN', header: 'X-TinySearch-Proxy-Token' }, managementToken: 'TINYSEARCH_MANAGEMENT_TOKEN' },
      identity: { header: 'X-TinySearch-User-Id' }
    },
    tinycontext: {
      ...uvx(TINYCONTEXT, 'tinycontext'),
      env: {
        ...contextEnv,
        TINYCONTEXT_TENANCY: 'proxy-header',
        TINYCONTEXT_TRUSTED_USER_HEADER: 'X-TinyContext-User-Id',
        TINYCONTEXT_TENANT_STORE_DIR: data('tinycontext', 'tenants'),
        TINYCONTEXT_TRUSTED_PROXY_CIDRS: '127.0.0.1/32'
      },
      serve: {
        proxyToken: { env: 'TINYCONTEXT_TRUSTED_PROXY_TOKEN', header: 'X-TinyContext-Proxy-Token' },
        managementToken: 'TINYCONTEXT_MANAGEMENT_TOKEN',
        secrets: ['TINYCONTEXT_TENANT_SECRET']
      },
      identity: { header: 'X-TinyContext-User-Id' }
    }
  };
}

/**
 * One instance's view of its configuration.
 *
 * Layers, lowest first: DEFAULTS < config file < env vars < `opts.config`.
 * Keys set in code are locked: the UI cannot change them, since a saved value
 * would be shadowed on the very next load anyway. `configFile: false` means no
 * file is read or written; UI changes then live in memory for this process.
 * `mcpServers` in code likewise replaces mcp.json and locks the MCP editor.
 */
export function createConfigSource(opts: ConfigOptions = {}) {
  const code: Partial<Config> = opts.config || {};
  const file = opts.configFile === false ? null
    : opts.configFile ? resolve(opts.configFile) : CONFIG_FILE;
  const mcpFile = opts.mcpFile ? resolve(opts.mcpFile)
    : file && file !== CONFIG_FILE ? resolve(dirname(file), 'mcp.json') : MCP_FILE;
  const secretsFile = opts.secretsFile ? resolve(opts.secretsFile)
    : !file ? null : file !== CONFIG_FILE ? resolve(dirname(file), 'tinywebui.secrets.json') : SECRETS_FILE;
  const codeServers = opts.mcpServers || null;
  const locked = new Set(Object.keys(code));
  let memory: Record<string, any> = {}; // stands in for the file when there is none
  let memorySecrets: Secrets = {};

  const readFile = (): Record<string, any> => {
    if (!file) return { ...memory };
    if (!existsSync(file)) return {};
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`Bad config at ${file}: ${err.message}`);
    }
  };
  const writeFile = (obj: Record<string, any>) => {
    if (!file) { memory = obj; return; }
    writeAtomic(file, JSON.stringify(obj, null, 2) + '\n');
  };
  const readSecrets = (): Secrets => {
    if (!secretsFile) return structuredClone(memorySecrets);
    if (!existsSync(secretsFile)) return {};
    try {
      return JSON.parse(readFileSync(secretsFile, 'utf8'));
    } catch (err) {
      throw new Error(`Bad secrets file at ${secretsFile}: ${err.message}`);
    }
  };
  const writeSecrets = (secrets: Secrets) => {
    if (!secretsFile) { memorySecrets = secrets; return; }
    writeAtomic(secretsFile, JSON.stringify(secrets, null, 2) + '\n');
  };

  // Not validated here: startup, reload and save check the result with configProblems().
  function load({ persistSecret = true } = {}): Config {
    const env: Partial<Config> = {};
    if (process.env.TINYWEBUI_BASE_URL) env.baseUrl = process.env.TINYWEBUI_BASE_URL;
    if (process.env.TINYWEBUI_API_KEY) env.apiKey = process.env.TINYWEBUI_API_KEY;
    if (process.env.OPENROUTER_API_KEY) env.apiKey = process.env.OPENROUTER_API_KEY;
    if (process.env.TINYWEBUI_MODEL) env.model = process.env.TINYWEBUI_MODEL;
    // Secrets can come from the environment, so committed config never holds them.
    if (process.env.TINYWEBUI_SESSION_SECRET) env.sessionSecret = process.env.TINYWEBUI_SESSION_SECRET;

    let fromFile = readFile();
    // Keys written into the config file by hand, or by a version before the
    // secrets file, move there on start. Read-only callers (the CLI) and a
    // frozen deployment leave the files alone; the keys still apply.
    const { shape, found, names } = extractSecrets(fromFile);
    if (names.length && persistSecret) {
      if (isFrozen()) log.warn(`${file ?? 'the config'} holds ${names.join(', ')}; move them to ${secretsFile} or the environment`);
      else {
        try {
          writeSecrets(mergeSecrets(readSecrets(), found));
          writeFile(shape);
          fromFile = shape;
          log.info(`moved ${names.join(', ')} from ${file} to ${secretsFile}`);
        } catch (err) {
          log.error(`could not move secrets out of ${file}: ${err.message}`);
        }
      }
    }
    const cfg: Config = { ...DEFAULTS, ...applySecrets(fromFile, readSecrets()), ...env, ...code };
    if (fromFile.access !== undefined || code.access !== undefined) cfg.access = mergeAccess(fromFile.access, code.access);
    // Partial retrieval blocks fill in from the defaults rather than replace them.
    // $TINYWEBUI_RETRIEVAL_MODE=lexical is the no-config way to opt out of hybrid.
    const envRetrieval = process.env.TINYWEBUI_RETRIEVAL_MODE ? { mode: process.env.TINYWEBUI_RETRIEVAL_MODE as RetrievalMode } : {};
    cfg.retrieval = { ...DEFAULTS.retrieval, ...(fromFile.retrieval || {}), ...envRetrieval, ...(code.retrieval || {}) };
    cfg.imageGeneration = { ...(cfg.imageGeneration?.models ? {} : DEFAULTS.imageGeneration), ...(fromFile.imageGeneration || {}), ...(code.imageGeneration || {}) };
    // A mistyped authMode must fail validation rather than disable login.
    if (typeof cfg.baseUrl === 'string') cfg.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
    Object.assign(cfg, flattenCatalog(cfg));
    cfg.model = defaultModel(cfg);
    // A session secret is required the moment auth is on; generate and persist
    // one rather than signing cookies with an empty key.
    if (hasAccounts(cfg.authMode) && !cfg.sessionSecret && persistSecret) {
      cfg.sessionSecret = randomBytes(32).toString('hex');
      try {
        writeSecrets({ ...readSecrets(), sessionSecret: cfg.sessionSecret });
      } catch (err) {
        log.error(`could not persist generated sessionSecret: ${err.message}`);
      }
    }
    return cfg;
  }

  /** Applies the writable, unlocked part of `patch`; locked keys are an error. */
  function save(patch: Record<string, unknown>): Config {
    if (isFrozen()) throw new LockedError('this deployment is frozen: change its files instead');
    const fileOnly = Object.keys(patch).filter((k) => FILE_ONLY.has(k));
    if (fileOnly.length) throw new LockedError(`set in files only, not editable here: ${fileOnly.join(', ')}`);
    const blocked = Object.keys(patch).filter((k) => WRITABLE.has(k) && locked.has(k));
    if (blocked.length) throw new LockedError(`set in code, not editable here: ${blocked.join(', ')}`);
    // Edits apply to the flat catalog the page sees; the file gets it nested.
    const current = readFile();
    Object.assign(current, flattenCatalog(current));
    const split = takeSecrets(patch, current, readSecrets());
    if (split.refused.length) throw new LockedError(`set from the environment, not editable here: ${split.refused.join(', ')}`);
    for (const [k, v] of Object.entries(split.patch)) {
      if (!WRITABLE.has(k)) continue;
      if (v === undefined) delete current[k]; else current[k] = v;
    }
    // Validate what the files would become before writing them.
    const problems = configProblems({ ...DEFAULTS, ...applySecrets(current, split.secrets), ...code });
    if (problems.length) throw new ConfigError(problems.join('; '));
    // Secrets first: a key is never lost between the two writes.
    writeSecrets(split.secrets);
    writeFile({ ...current, ...nestCatalog(current) });
    return load();
  }

  // `frozen` may be set in code or in the file; code wins, like any key.
  function isFrozen() {
    if (code.frozen !== undefined) return Boolean(code.frozen);
    try { return Boolean(readFile().frozen); } catch { return false; }
  }
  const lockedNow = () => (isFrozen() ? new Set([...locked, ...WRITABLE]) : locked);

  const readMcp = () => {
    if (codeServers) return JSON.stringify({ mcpServers: codeServers }, null, 2) + '\n';
    if (!existsSync(mcpFile)) {
      return JSON.stringify({ mcpServers: defaultMcpServers(load({ persistSecret: false }).authMode) }, null, 2) + '\n';
    }
    return readFileSync(mcpFile, 'utf8');
  };

  return {
    load,
    save,
    public: (cfg: Config) => ({
      ...publicConfig(cfg), lockedKeys: [...lockedNow()], mcpLocked: Boolean(codeServers) || isFrozen(),
      keyClasses: Object.fromEntries([...WRITABLE, ...FILE_ONLY].map((k) => [k, keyClass(k, lockedNow())]))
    }),
    lockedKeys: () => new Set(lockedNow()),
    /** The raw mcp.json (or code) server map, throwing on bad JSON -- for tooling that must not guess. */
    strictMcpServers(): McpServers {
      const parsed = JSON.parse(readMcp());
      return parsed.mcpServers || parsed;
    },
    /** Users pinned in code's access.users: admins cannot overrule these. */
    codeAccessUsers: (): NonNullable<AccessConfig['users']> => ({ ...(code.access?.users || {}) }),
    /** Low-level access for the policy write-back: read and replace the JSON file. */
    readFile,
    writeFile,
    path: () => file,
    secretsPath: () => secretsFile,
    /** Secret values the config file holds as written, by name (they move out on start). */
    secretsInFile: () => extractSecrets(readFile()).names,
    mcpPath: () => (codeServers ? null : mcpFile),
    get mcpLocked() { return Boolean(codeServers) || isFrozen(); },
    isFrozen,
    /** The folder TinyWebUI keeps its data in: `${TINYWEBUI_DATA_DIR}` in mcp.json. */
    dataDir: (): string => dirname(file || CONFIG_FILE),
    /**
     * A served MCP server's stored secret (mcp_serve.ts), generated on first
     * use and kept in the secrets file, so it survives restarts. Without
     * `create` (a connection test) a new one is made up and not kept.
     */
    mcpSecret: (server: string, name: string, { create = true }: { create?: boolean } = {}): string => {
      const secrets = readSecrets();
      const stored = secrets.mcp?.[server]?.[name];
      if (stored) return stored;
      const value = randomBytes(32).toString('hex');
      if (!create) return value;
      writeSecrets({ ...secrets, mcp: { ...(secrets.mcp || {}), [server]: { ...(secrets.mcp?.[server] || {}), [name]: value } } });
      return value;
    },
    dbPath: (cfg?: Pick<Config, 'dbPath'>): string => {
      const set = opts.dbPath || process.env.TINYWEBUI_DB || cfg?.dbPath;
      if (set === ':memory:') return set;
      return set ? resolve(set) : resolve(dirname(file || CONFIG_FILE), 'tinywebui.db');
    },
    /** Raw text of mcp.json, so the editor round-trips comments-free but verbatim. */
    readMcpFile: readMcp,
    loadMcpServers(): McpServers {
      try {
        const parsed = JSON.parse(readMcp());
        // Accept both {"mcpServers": {...}} and a bare {...} map.
        return parsed.mcpServers || parsed || {};
      } catch (err) {
        log.error(`${mcpFile} is not valid JSON: ${err.message}`);
        return {};
      }
    },
    /** Validates before writing, so a typo cannot leave an unparseable file behind. */
    saveMcpFile(text: string): McpServers {
      if (codeServers) throw new LockedError('MCP servers are set in code, not editable here');
      if (isFrozen()) throw new LockedError('this deployment is frozen: change mcp.json instead');
      const parsed = JSON.parse(text);
      const servers: McpServers = parsed.mcpServers || parsed;
      for (const [name, spec] of Object.entries(servers)) {
        if (!spec || (!spec.command && !spec.url)) {
          throw new Error(`"${name}" needs either "command" (stdio) or "url" (http)`);
        }
      }
      const identity = [...serversIdentityProblems(servers), ...Object.entries(servers).flatMap(([n, s]) => [...serveProblems(n, s), ...hiddenToolsProblems(n, s)])];
      if (identity.length) throw new Error(identity.join('; '));
      // Headers and env here can hold tokens: owner-only, like the config.
      writeAtomic(mcpFile, text.endsWith('\n') ? text : text + '\n');
      return servers;
    },
  };
}

export type ConfigSource = ReturnType<typeof createConfigSource>;

export class LockedError extends Error {}

/** A save that would leave the config invalid: the caller's mistake, not the server's. */
export class ConfigError extends Error {}

// Keys that are not in DEFAULTS but are still settings.
const EXTRA_KEYS = new Set(['access']);
const ENUMS: Record<string, readonly unknown[]> = {
  authMode: [...AUTH_MODES],
  cacheTtl: CACHE_TTLS,
  cacheMode: CACHE_MODES,
  reasoningReplay: REASONING_REPLAY,
  toolApproval: TOOL_APPROVALS,
};
const kind = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/**
 * Every problem with a loaded config: unknown keys (usually typos), values of
 * the wrong type or outside their allowed set, plus the policy checks in
 * validateConfig(). Startup, reload, save and `tinywebui validate` all refuse
 * a config with any.
 */
function imageGenerationProblems(g: any, cfg: Record<string, any>): string[] {
  if (!g || typeof g !== 'object' || Array.isArray(g)) return ['imageGeneration must be an object'];
  const out: string[] = [];
  if ('models' in g) return catalogProblems(g, Array.isArray(cfg.connectors) ? cfg.connectors : []);
  for (const k of Object.keys(g)) if (!Object.hasOwn(DEFAULTS.imageGeneration,k)) out.push(`unknown setting "imageGeneration.${k}"`);
  for (const k of ['model', 'connector', 'size']) {
    if (g[k] !== undefined && typeof g[k] !== 'string') out.push(`imageGeneration.${k} must be a string`);
  }
  if (g.api !== undefined && !IMAGE_APIS.includes(g.api)) out.push(`imageGeneration.api must be one of ${IMAGE_APIS.join(', ')}`);
  if (g.size && !/^\d{2,5}x\d{2,5}$/.test(g.size)) out.push('imageGeneration.size must look like 1024x1024');
  if (g.connector && Array.isArray(cfg.connectors) && !cfg.connectors.some((c: any) => c?.id === g.connector)) {
    out.push(`imageGeneration.connector "${g.connector}" is not one of the connectors`);
  }
  return out;
}

function retrievalProblems(r: any): string[] {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return ['retrieval must be an object'];
  const out: string[] = [];
  for (const k of Object.keys(r)) if (!(k in DEFAULTS.retrieval)) out.push(`unknown setting "retrieval.${k}"`);
  if (r.mode !== undefined && !['auto', 'lexical', 'dense', 'hybrid'].includes(r.mode)) out.push('retrieval.mode must be one of auto, lexical, dense, hybrid');
  for (const k of ['model', 'modelDir', 'modelSha256', 'queryPrefix', 'documentPrefix']) {
    if (r[k] !== undefined && typeof r[k] !== 'string') out.push(`retrieval.${k} must be a string`);
  }
  if (r.modelSha256 && !/^[0-9a-fA-F]{64}$/.test(r.modelSha256)) out.push('retrieval.modelSha256 must be a 64-character hex sha256');
  if (r.denseWeight !== undefined && !(typeof r.denseWeight === 'number' && r.denseWeight > 0 && r.denseWeight < 1)) {
    out.push('retrieval.denseWeight must be a number between 0 and 1 (exclusive); use mode "dense" or "lexical" for the extremes');
  }
  if (r.rrfK !== undefined && !(Number.isInteger(r.rrfK) && r.rrfK >= 0)) out.push('retrieval.rrfK must be a whole number >= 0');
  const size = r.passageSize ?? DEFAULTS.retrieval.passageSize;
  if (!(Number.isInteger(size) && size >= 200 && size <= 20000)) out.push('retrieval.passageSize must be a whole number of characters from 200 to 20000');
  if (r.passageOverlap !== undefined && !(Number.isInteger(r.passageOverlap) && r.passageOverlap >= 0 && r.passageOverlap < size / 2)) {
    out.push('retrieval.passageOverlap must be a whole number >= 0 and under half of passageSize');
  }
  if (r.chunkOverlap !== undefined && !(Number.isInteger(r.chunkOverlap) && r.chunkOverlap >= 0 && r.chunkOverlap <= 128)) {
    out.push('retrieval.chunkOverlap must be a whole number of tokens from 0 to 128');
  }
  return out;
}

export function configProblems(raw: Record<string, any>): string[] {
  const cfg: Record<string, any> = { ...raw, ...flattenCatalog(raw) };
  const problems: string[] = [];
  for (const [key, value] of Object.entries(cfg)) {
    if (!(key in DEFAULTS) && !EXTRA_KEYS.has(key)) { problems.push(`unknown setting "${key}"`); continue; }
    if (ENUMS[key]) {
      if (!ENUMS[key].includes(value)) problems.push(`${key} must be one of ${ENUMS[key].join(', ')} (got ${JSON.stringify(value)})`);
      continue;
    }
    if (key === 'models' || key === 'connectors') continue; // modelProblems/connectorProblems, below, know the shape
    if (key === 'retrieval') {
      problems.push(...retrievalProblems(value));
      continue;
    }
    if (key === 'imageGeneration') {
      problems.push(...imageGenerationProblems(value, cfg));
      continue;
    }
    if (key === 'frozen' || key === 'autoMigrate') {
      if (typeof value !== 'boolean') problems.push(`${key} must be true or false`);
      continue;
    }
    if (!(key in DEFAULTS)) continue;
    if (key === 'compactionMaxTokens') {
      if (!(Number.isInteger(value) && value >= 256)) problems.push('compactionMaxTokens must be a whole number >= 256');
      continue;
    }
    if (key === 'sessionTtlDays') {
      // The cookie's Max-Age is whole seconds of this, so a fraction of a day is fine; none or less is not.
      if (!(typeof value === 'number' && value > 0 && value <= 3650)) problems.push('sessionTtlDays must be a number of days above 0 and at most 3650');
      continue;
    }
    if (key === 'askUserTimeoutSeconds') {
      if (!(Number.isInteger(value) && value >= 0)) problems.push('askUserTimeoutSeconds must be a whole number of seconds >= 0 (0: no timeout)');
      continue;
    }
    const want = kind(DEFAULTS[key as keyof typeof DEFAULTS]);
    const got = kind(value);
    // A null default is an optional number (temperature, maxTokens).
    const ok = want === 'null' ? got === 'null' || (got === 'number' && Number.isFinite(value))
      : want === 'number' ? got === 'number' && Number.isFinite(value)
      : got === want;
    if (!ok) problems.push(`${key} must be ${want === 'null' ? 'a number or null' : `a${want === 'array' || want === 'object' ? 'n' : ''} ${want}`} (got ${got})`);
  }
  return [...problems, ...connectorProblems(cfg), ...modelProblems(cfg), ...declaredProblems(cfg), ...validateConfig(cfg), ...refProblems(cfg)];
}

// Only the knobs the UI is allowed to change. Secrets stay server-side.
export const WRITABLE = new Set([
  'model', 'systemPrompt', 'temperature', 'maxTokens', 'maxToolRounds', 'askUserTimeoutSeconds',
  'cacheTtl', 'cacheMode', 'compactThreshold', 'keepTurns', 'maxInlineChars',
  'compactMinSaved', 'maxTurnChars', 'maxHistoryTokens', 'timezone', 'theme',
  'toolApproval', 'confirmTools', 'autoApproveTools', 'disabledTools',
  'imageGeneration', 'assistantEnabled', 'assistantDefaults', 'assistantModel', 'assistantPrompt', 'assistantReplyPass', 'assistantNoEmDashes',
  'assistantScreenshots', 'assistantCheckIn', 'chatSearchAssistants',
  // The deployment's endpoints and catalog: only the sole user or an admin may
  // send these (see SECRET_PATCH_KEYS in policy.js); keys are write-only.
  'baseUrl', 'apiKey', 'models', 'connectors',
  'llmCompaction', 'autoTitle', 'progressUpdates', 'compactionMaxTokens', 'expandCharBudget', 'cache', 'reasoningReplay', 'extraBody'
]);

// A short tail is enough to tell two keys apart in a list; short keys show none.
const keyHint = (key: string | undefined) => (key && key.length >= 12 ? key.slice(-4) : null);

/**
 * API keys are write-only: the page learns that one is set (and its last four
 * characters), never the value. Where a save puts them is takeSecrets() in
 * secrets.ts.
 */

/** The patch as it may be logged: secret values replaced by whether they were set. */
export function redactSecrets(patch: Record<string, any>): Record<string, any> {
  const out = { ...patch };
  if ('apiKey' in out) out.apiKey = Boolean(out.apiKey);
  if (Array.isArray(out.connectors)) {
    out.connectors = out.connectors.map((c: any) => (c && typeof c === 'object' && 'apiKey' in c ? { ...c, apiKey: Boolean(c.apiKey) } : c));
  }
  return out;
}

export function publicConfig(cfg: Config) {
  // Declared items reach the page through their own routes, each to who may see it: a prompt here would reach everyone.
  const { apiKey, authPassword, sessionSecret, googleClientSecret, connectors, themes: _t, assistants: _a, automations: _m, ...rest } = cfg;
  return {
    ...rest,
    connectors: (Array.isArray(connectors) ? connectors : []).map(({ apiKey: key, ...c }) => ({ ...c, hasApiKey: Boolean(key), keyHint: keyHint(key) })),
    keyHint: keyHint(apiKey),
    modelLabel: labelFor(cfg, cfg.model),
    hasApiKey: Boolean(apiKey),
    // Whether the default model's turns have an endpoint to go to.
    ready: hasEndpoint(cfg),
    // Whether the top-level endpoint serves anything, so the page shows it:
    // a URL, a key, or a model naming no connector. Otherwise the page offers
    // connectors only.
    usesDefaultEndpoint: Boolean(cfg.baseUrl) || Boolean(apiKey)
      || (Array.isArray(cfg.models) && cfg.models.some((m) => !m.connector)),
    hasGoogleAuth: Boolean(cfg.googleClientId),
  };
}

// The file-driven instance the CLI has always used, kept as plain functions.
const fileSource = createConfigSource();
export const configPath = () => fileSource.path();
export const mcpPath = () => fileSource.mcpPath();
export const dbPath = (cfg?: Pick<Config, 'dbPath'>) => fileSource.dbPath(cfg);
export const readMcpFile = () => fileSource.readMcpFile();
export const loadMcpServers = () => fileSource.loadMcpServers();
export const saveMcpFile = (text: string) => fileSource.saveMcpFile(text);
export const loadConfig = () => fileSource.load();
export const saveConfig = (patch: Record<string, unknown>) => fileSource.save(patch);
