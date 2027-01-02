/**
 * The shapes of API replies that both sides read. The server builds each
 * reply typed against one of these (`satisfies`), and the page reads it typed,
 * so a renamed or dropped field fails to compile on both sides instead of
 * showing as a blank on the page at runtime.
 *
 * The page asks for a reply by its type: `api.get<ToolsReply>('/api/tools')`.
 * Not every reply is here yet: the rest (chats, the sign-in forms, files, themes) are
 * still read as loose JSON, api.ts's default, and move here as their area is
 * next touched.
 */
import type { AssistantAvatar, AssistantDef, AssistantWorkspaceDefaults, AssistantModelSettings, SearchAs } from './assistant.ts';
import type { ToolPrefs } from './tool_prefs.ts';
import type { AuthMode, CacheMode, CacheTtl, ReasoningReplay, RoleModelSettingKey, RoleSettingKey, ThinkingChoice, ThinkingLevel, ThinkingSend, ToolApproval } from './settings.ts';

/* ---------- who is asking: GET /api/auth/me ---------- */

/** Where the setup code is found: $TINYWEBUI_SETUP_CODE, a container's log, or the server's own. */
export type SetupCodeFrom = 'env' | 'container' | 'server';

/**
 * Who is asking and what the page may offer them. Someone waiting or turned
 * away gets who they are and nothing about the app. With `?chat=`, the model
 * fields answer for that chat, which keeps its own model.
 */
export interface MeReply {
  authMode: AuthMode;
  /** A fresh multiuser installation: the sign-in page creates the administrator. */
  needsSetup: boolean;
  setupCodeRequired: boolean;
  /** Null unless a code is required. */
  setupCodeFrom: SetupCodeFrom | null;
  /** The sign-in page offers "Request access". */
  canRequest: boolean;
  logoutUrl: string;
  /** What the sign-in button names ("Sign in with ..."); empty unless authMode is 'oidc'. */
  oidcProvider: string;
  isAdmin: boolean;
  /** What this person may personalise, and their saved instructions (with accounts only). */
  customize: string[];
  instructions: string;
  features: string[];
  models: string[] | '*';
  /**
   * How many models this person can pick from: a catalog's entries, or the
   * ids their role is held to. Null when the provider's own list is open
   * ended (any id can be typed), so there is always something to pick.
   */
  modelChoices: number | null;
  model: string | null;
  modelLabel: string | null;
  /** What the admin left on for this model; both default to on. */
  modelImages: boolean;
  modelTools: boolean;
  /** The levels this model lets a person pick, and its default; null when it leaves thinking to the provider. */
  thinking: { default: ThinkingChoice, choices: ThinkingChoice[] } | null;
  user: { id: string, email: string | null, name: string | null, role: string, status: UserStatusView } | null;
  /** Their display name is set in the config file (access.displayNames), so it is not changed here. */
  nameFromConfig: boolean;
  /** A local account with a password of its own to change. */
  hasPassword: boolean;
  /** The one password rule, so every form can say it before the server has to. */
  passwordMin: number;
}

/* ---------- the Files page and the library: GET /api/images, GET /api/outputs ---------- */

/** An image someone attached to a chat; its bytes are /api/images/:messageId/:index. */
export interface ImageSummary {
  messageId: number;
  index: number;
  chatId: string;
  chatTitle: string;
  filename: string | null;
  mime: string;
  created_at: number | null;
}
export interface ImagesReply { images: ImageSummary[] }

/** What the model made: a file (create_file) or an image (generate_image). */
export type OutputKind = 'file' | 'image';
/** One output, without its bytes (/api/outputs/:id). */
export interface OutputSummary {
  id: string;
  chatId: string;
  chatTitle: string;
  kind: OutputKind;
  filename: string;
  mime: string;
  size: number;
  created_at: number;
}
export interface OutputsReply { outputs: OutputSummary[] }

/* ---------- tools: GET /api/tools, and every route that answers with it ---------- */

/** One tool, as the tools panel and the composer's + menu list it (McpHub.inventory). */
export interface ToolView {
  name: string;
  /** true, false, or 'partly' for a tool that only reads for some arguments. */
  readOnly: boolean | 'partly';
  description?: string;
  /** The tool's JSON Schema, as its server sent it. */
  parameters?: Record<string, unknown>;
  disabled: boolean;
}

/** A tool's own approval: 'default' follows the global toolApproval. */
export type ToolOverride = 'ask' | 'auto' | 'default';

/** An MCP server's connection, as the tools panel shows it. */
export interface McpServerStatus {
  name: string;
  status: 'ok' | 'disabled' | 'error';
  error: string | null;
  /** What to install when the server's launcher is missing. */
  install: { name: string, url: string } | null;
  instructions: string | null;
  /** Which header carries the user (never a value): a per-user server. */
  identity: { header: string, claim: string } | null;
  /** How often it has failed, and when it is tried again on its own (null: only by hand). */
  retry: { attempts: number, nextAt: number | null } | null;
  /** Shipped with TinyWebUI rather than added by someone. */
  bundled: boolean;
}

export interface ToolsReply {
  internal: ToolView[];
  servers: (McpServerStatus & { tools: (ToolView & { approval: ToolOverride })[] })[];
  disabledTools: string[];
  toolApproval: ToolApproval;
}

/** A tool as the model is offered it: GET /api/config and POST /api/mcp list these. */
export interface ToolBrief {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

/* ---------- mcp.json: GET and POST /api/mcp ---------- */

export interface McpFileReply {
  path: string | null;
  text: string;
  /** Set in code or frozen: shown, not saved. */
  locked: boolean;
  /** Names what the file said: sent back with a save, which is refused (412) if someone saved in between. */
  revision: string;
}

/** An environment variable or header in the server form. A null value is set but not shown. */
export interface McpNamedValue { name: string; value: string | null }

/** One entry of mcp.json as the server form shows it: GET /api/mcp/servers. Credentials are masked. */
export interface McpServerView {
  name: string;
  type: 'local' | 'remote';
  disabled: boolean;
  command: string;
  /** `hidden`: only a mask is shown; an edit sends { keep: <its index> } to leave it as it is. */
  args: { text: string; hidden: boolean }[];
  cwd: string;
  env: McpNamedValue[];
  url: string;
  /** The URL holds a credential, so `url` is a mask of it. */
  urlHidden: boolean;
  transport: 'http' | 'sse';
  headers: McpNamedValue[];
  identity: { header: string; claim?: string } | null;
  serve: Record<string, unknown> | null;
  siteIcons: boolean | null;
  hiddenTools: string[];
  bundled: boolean;
  /** Fields the form does not know. It leaves them alone. */
  otherFields: string[];
}

export interface McpServersReply {
  path: string | null;
  locked: boolean;
  revision: string;
  servers: McpServerView[];
  /** Why the file cannot be read, when it cannot. */
  error: string | null;
}

/** What POST and PATCH /api/mcp/servers answer. */
export interface McpServerSaved extends McpServersReply {
  /** Said about what was just written: a key kept in the file, a command that is not installed. */
  notes: string[];
}

/**
 * An edit to one server: only the fields to change. In env and headers null
 * removes a name, and one that is not mentioned stays as it is.
 */
export interface McpServerEdit {
  command?: string;
  args?: (string | { keep: number })[];
  cwd?: string;
  env?: Record<string, string | null>;
  url?: string;
  transport?: 'http' | 'sse';
  headers?: Record<string, string | null>;
  identity?: { header: string; claim?: string } | null;
  serve?: Record<string, unknown> | null;
  siteIcons?: boolean | null;
  hiddenTools?: string[] | null;
  disabled?: boolean;
}

/** POST /api/mcp/servers/test: what a server said when it was connected on the side. */
export interface McpTestReply {
  ok: boolean;
  error: string | null;
  install: { name: string, url: string } | null;
  tools: { name: string; description: string }[];
}

export interface McpSaveReply {
  tools: ToolBrief[];
  mcpErrors: string[];
}

/* ---------- settings: GET and POST /api/config ---------- */

/** A model in the catalog (config/models.ts ModelEntry). */
export interface ModelEntryView {
  id: string;
  model?: string;
  label?: string;
  description?: string;
  enabled?: boolean;
  connector?: string;
  images?: boolean;
  tools?: boolean;
  /** Tokens one request may hold; unset: read from the endpoint. */
  contextWindow?: number;
  /** The MCP servers this model is offered; unset means all (config/models.ts). */
  mcpServers?: string[];
  /** Older form of images/tools; still read. */
  tags?: string[];
  systemPrompt?: string;
  temperature?: number | null;
  maxTokens?: number | null;
  maxToolRounds?: number;
  cacheMode?: CacheMode;
  cacheTtl?: CacheTtl;
  extraBody?: Record<string, unknown>;
  reasoningReplay?: ReasoningReplay;
  thinking?: { default?: ThinkingChoice, choices?: ThinkingChoice[], send?: ThinkingSend, values?: Partial<Record<ThinkingLevel, string>> };
}

/** An endpoint other than the default one; its key is write-only, so only whether one is set. */
export interface ConnectorView {
  id: string;
  label?: string;
  baseUrl: string;
  models?: ModelEntryView[];
  hasApiKey: boolean;
  keyHint: string | null;
}

/**
 * The deployment's settings as this person may see them (configFor in
 * server.ts): an admin gets all of it, anyone else the same without the keys,
 * endpoints and trust settings, so every field is optional.
 */
/* ---------- assistants: /api/assistants ---------- */

/** One assistant as the sidebar lists it, with this person's thread's state. */
export interface AssistantListing {
  imageModel?: string | null;
  id: string;
  name: string;
  description?: string;
  avatar: AssistantAvatar;
  /** Everyone sees it (made by someone who may change the workspace). */
  shared: boolean;
  /** The app's own (Tiny): editable, never deleted. */
  builtin: boolean;
  /** Declared in the config file, which alone changes it. */
  fromConfig: boolean;
  editable: boolean;
  deletable: boolean;
  /** The model it always answers with, or null for the composer's pick. */
  model: string | null;
  /** This person's thread with it, once they have opened it. */
  chatId: string | null;
  unread: boolean;
  unreadCount: number;
  unreadThrough: number;
  running: boolean;
  /** The newest message in the thread, quoted to one line. */
  last: { text: string; at: number | null; from: 'you' | 'assistant' } | null;
  /** When the thread last changed, for the list's order. */
  activeAt: number | null;
}

/** GET /api/assistants. */
export interface AssistantsReply {
  /** Assistants are on for this workspace (assistantEnabled); off, the list is empty and the sidebar entry is gone. */
  enabled: boolean;
  /** This person may make shared assistants and edit them. */
  canShare: boolean;
  assistants: AssistantListing[];
}

/** GET, POST and PATCH /api/assistants/:id: the listing and the whole definition. */
export interface AssistantDetailReply extends AssistantListing {
  def: AssistantDef;
}

export interface AssistantModelView extends ModelChoice {
  values: AssistantModelSettings;
  enforced: string[];
  toolApproval?: ToolApproval;
}
export interface AssistantDefaultsReply {
  imageModels: import('./image_models.ts').ImageChoice[];
  defaultImageModel?: string;
  catalog: AssistantModelView[];
  inherited: AssistantModelView | null;
  defaults: AssistantWorkspaceDefaults;
  replies: { replyPass: boolean; noEmDashes: boolean; screenshots: boolean };
  tinyPrompt?: string;
  tinyTime: string;
  ordinarySearch: boolean;
}

/** GET /api/assistants/tools: what an assistant may be given, out of what this person may use. */
export interface AssistantToolsReply {
  /**
   * memory: it holds long-term memories, so an assistant with none is not given it.
   * ownMemory: an assistant with its own memory is kept apart there.
   */
  servers: { name: string; memory: boolean; ownMemory: boolean; tools: { name: string; description?: string }[] }[];
  builtins: { name: string; description?: string }[];
}

/** GET /api/assistants/:id/memory: what an assistant remembers apart from the person's shared memory, by server. */
export interface AssistantMemoryReply {
  /** count: null when the server does not say. views: to look through it, as on the MCP page. */
  servers: { name: string; count: number | null; views: ViewInfo[]; error: string | null }[];
}

export interface ConfigReply {
  model?: string;
  modelLabel?: string;
  models?: ModelEntryView[];
  connectors?: ConnectorView[];
  baseUrl?: string;
  hasApiKey?: boolean;
  keyHint?: string | null;
  /** Whether the default model's turns have an endpoint to go to. */
  ready?: boolean;
  usesDefaultEndpoint?: boolean;
  systemPrompt?: string;
  temperature?: number | null;
  maxTokens?: number | null;
  maxToolRounds?: number;
  askUserTimeoutSeconds?: number;
  extraBody?: Record<string, unknown>;
  cache?: boolean;
  cacheMode?: CacheMode;
  cacheTtl?: CacheTtl;
  reasoningReplay?: ReasoningReplay;
  compactThreshold?: number;
  keepTurns?: number;
  compactMinSaved?: number;
  maxInlineChars?: number;
  maxTurnChars?: number;
  maxHistoryTokens?: number;
  llmCompaction?: boolean;
  autoTitle?: boolean;
  progressUpdates?: boolean;
  assistantEnabled?: boolean;
  assistantDefaults?: AssistantWorkspaceDefaults;
  imageGeneration?: import('./image_models.ts').ImageGenerationConfig;
  assistantModel?: string;
  assistantPrompt?: string;
  assistantReplyPass?: boolean;
  assistantNoEmDashes?: boolean;
  assistantScreenshots?: boolean;
  assistantCheckIn?: string;
  chatSearchAssistants?: boolean;
  compactionMaxTokens?: number;
  expandCharBudget?: number;
  timezone?: string;
  toolApproval?: ToolApproval;
  disabledTools?: string[];
  frozen?: boolean;
  /** Keys set in code: shown, never posted. */
  lockedKeys?: string[];
  /** Someone without the settings feature: they see the settings but cannot change them. */
  readOnly?: true;
  /** GET only: the tools the model is offered, and the MCP servers that failed. */
  tools?: ToolBrief[];
  mcpErrors?: string[];
}

/* ---------- MCP servers' management pages: /api/integrations ---------- */

export type FieldFormat = 'text' | 'multiline' | 'number' | 'datetime';
export interface ViewParam { name: string, label: string, type: 'text' | 'enum', maxLength?: number, values?: string[] }
export interface ViewColumn { key: string, label: string, format: FieldFormat }
export interface ActionInput { label: string, initial: string | null, maxLength: number, multiline: boolean }

/** A management view as the browser may know it: never the tools or resources behind it (management.ts publicView). */
export interface ViewInfo {
  id: string;
  title: string;
  kind: 'stats' | 'table';
  scope: 'user' | 'instance';
  pageSize: number;
  params: ViewParam[];
  columns: ViewColumn[];
  rowKey: string | null;
  hasDetail: boolean;
  actions: { id: string, label: string, target: 'row' | 'view', input: ActionInput | null, destructive: boolean, confirm: string | null }[];
}
export type ViewAction = ViewInfo['actions'][number];

/** One connected MCP server on the MCP page, with its management page when it offers one. */
export interface IntegrationServer {
  name: string;
  status: McpServerStatus['status'];
  error: string | null;
  perUser: boolean;
  shared: boolean;
  tools: number;
  bundled: boolean;
  managed: boolean;
  manifest: {
    id: string, title: string, description: string, icon: string, version: string,
    views: (ViewInfo & { available: boolean, reason: string | null })[]
  } | null;
  manageError?: string;
}

export interface IntegrationsReply {
  multiUser: boolean;
  servers: IntegrationServer[];
}

/** What a server says about a value: scalars only, bounded (management.ts). */
export type Scalar = string | number | boolean | null;
export type ViewRow = Record<string, Scalar>;

export interface StatsData {
  items: { label: string, value: Scalar, unit: string | null, hint: string | null, format: FieldFormat | null }[];
  notice: string | null;
}
export interface TableData {
  rows: ViewRow[];
  total: number | null;
  offset: number;
  limit: number;
  hasMore: boolean;
  notice: string | null;
}
/** A view's data: stats or a table, as its view's `kind` says. */
export type ViewData = (StatsData & { rows?: undefined }) | (TableData & { items?: undefined });

/** One row opened: labelled fields, and the row its actions bind to. */
export interface DetailData {
  fields: { label: string, value: Scalar, format: FieldFormat }[];
  row: ViewRow | null;
}

export interface ActionReply { ok: boolean, message: string }

/* ---------- admin: /api/admin/* ---------- */

export type UserStatusView = 'pending' | 'approved' | 'disabled';

/** A person on People & roles (adminUserView in routes/admin.ts). */
export interface AdminUserView {
  id: string;
  email: string | null;
  name: string | null;
  role: string;
  status: UserStatusView;
  createdAt: number;
  lastLoginAt: number | null;
  chatCount: number | null;
  /** A local account an admin can set a password for. */
  hasPassword: boolean;
  /** What they wrote when asking for access, while the request waits. */
  note: string | null;
}

export interface AdminUsersReply {
  fingerprint: string;
  users: (AdminUserView & { pinnedInCode: 'bootstrapAdmins' | 'access.users' | null })[];
}

export interface InviteView { id: string, email: string | null, createdAt: number, expiresAt: number }
export interface InviteCreatedReply { invite: InviteView, token: string, path: string }

/** What a role grants, spelled out, and how many people hold it. */
export interface RoleView {
  name: string;
  builtin: boolean;
  /** The admin role: always everything, only its settings change. */
  fixed: boolean;
  features: string[];
  models?: string[] | '*';
  customize?: string[];
  settings?: Partial<Record<RoleSettingKey, unknown>>;
  modelSettings?: Record<string, Partial<Record<RoleModelSettingKey, unknown>>>;
  users: number;
}

export interface AdminPolicyReply {
  features: string[];
  customizable: string[];
  models: string[];
  roles: RoleView[];
  newUsers: 'approved' | 'pending';
  allowRequests: boolean;
  /** Set in code or frozen: shown, not changed. */
  locked: boolean;
}

/** A chat in oversight's list of someone's chats. */
export interface AdminChatRow { id: string, title: string, updated_at: number, running: boolean }

export interface AdminChatsReply {
  user: AdminUserView;
  chats: AdminChatRow[];
  summary: { rounds: number, pricedRounds: number, reportedCost: number | null };
}

/** A stored message as oversight shows it: read only, drawn as text or through Markdown. */
export interface AdminMessageView {
  role: string;
  /** Text, or parts (text and images) as the provider takes them. */
  content?: string | { type: string, text?: string }[] | null;
  compacted?: true;
  images?: unknown[];
  tool_calls?: { function?: { name?: string, arguments?: string } }[];
}

export interface AdminChatReply {
  id: string;
  title: string;
  updatedAt: number;
  owner: AdminUserView | null;
  running: boolean;
  messages: AdminMessageView[];
  documents: { id: string, filename: string }[];
}

/** One server as oversight lists another person's connectors: their views, or why there are none. */
export interface OverseenServer { name: string, perUser: boolean, title: string, icon: string | null, views: ViewInfo[], reason: string | null }

export interface AdminConnectorsReply {
  user: { id: string, name: string | null, email: string | null };
  servers: OverseenServer[];
}

export interface DocumentTextReply { filename: string, mime: string | null, content: string }

/* ---------- context: GET /api/context ---------- */

/**
 * One share of the request a chat's next turn would send: its conversation,
 * the tool output in it, the summary standing in for older messages, the
 * system prompt, or one server's tool definitions.
 */
export type ContextPartKind = 'messages' | 'results' | 'summary' | 'system' | 'tools';

export interface ContextPart {
  kind: ContextPartKind;
  /** For tools: the MCP server whose they are, or null for the built-ins. */
  server: string | null;
  tokens: number;
}

/** The recent sidebar page and unread totals for the whole workspace scope. */
export interface ChatListReply {
  chats: {
    id: string; title: string; folder: string | null; updated_at: number; running: boolean;
    unread: boolean; unreadThrough: number; parent_id: string | null; pinned_at: number | null;
    /** Who may find it with search_chats (SEARCH_AS in shared/assistant.ts). */
    search_as: SearchAs;
  }[];
  unreadCount: number;
  unreadFolders: Record<string, number>;
  unreadByChat: Record<string, number>;
}

/** How full a chat's context is (the composer's context meter). */
export interface ContextReply {
  /** Tokens the next request holds before the new message: estimated, and scaled to the provider's own count when it gave one. */
  used: number;
  parts: ContextPart[];
  /** How many tokens a request to this model may hold, or null when neither its setting nor its endpoint says. */
  window: number | null;
  windowFrom: 'setting' | 'endpoint' | null;
  /** The estimate was scaled to what the provider counted for this chat's last request. */
  calibrated: boolean;
  /** Past this much conversation the oldest messages stop being sent: maxHistoryTokens, fitted under the window; 0: never. */
  historyLimit: number;
  /** Tokens kept for the reply (the model's max output), when one is set. */
  reply: number | null;
  replyReserved: number | null;
  remaining: number | null;
  capacityWarning: string | null;
}

/* ---------- usage: GET /api/usage ---------- */

/** Where a share of a request's tokens went (harness/attribution.ts), summed over requests. */
export interface AttributionTotal {
  requests: number;
  input: AttributionSide;
  output: AttributionSide;
  cached: number;
}
export interface AttributionSide { total: number, reported: number, buckets: { category: string, tokens: number, source: string, capability?: string }[] }

/** One model's tokens on one day. */
export interface DayModelUsage {
  model: string;
  in: number;
  out: number;
  cached: number;
  requests?: number;
  cost?: number;
  pricedRounds?: number;
  attribution?: AttributionTotal;
}

export interface DayUsage {
  day: string;
  in: number;
  out: number;
  cached: number;
  cost?: number;
  pricedRounds?: number;
  models: DayModelUsage[];
}

export type CacheMissReason = 'prefix' | 'switch' | 'expired' | 'stub' | 'provider';

export interface UsageStatistics {
  /** Every model (and the upstreams serving it) there is usage for: what the filter offers. */
  targets: { model: string, providers: string[] }[];
  auxiliary: { requests: number, cost: number | null };
  cache: {
    reportedRounds: number;
    input: number;
    cached: number;
    written: number;
    hitShare: number | null;
    saved: number | null;
    savedShare: number | null;
    rates: { model: string, provider: string | null, full: number, cache: number }[];
    savedRounds: number;
    judged: number;
    misses: Record<CacheMissReason, number>;
  };
  rounds: number;
  pricedRounds: number;
  unpricedRounds: number;
  reportedCost: number | null;
  averageRoundCost: number | null;
  completedAnswers: number;
  pricedAnswers: number;
  averageAnswerCost: number | null;
  averageAnswerTokens: number | null;
  averageRoundsPerAnswer: number | null;
  toolCalls: number;
  models: { model: string, in: number, out: number, cached: number, rounds: number, pricedRounds: number, cost: number | null }[];
  tools: { name: string, calls: number }[];
}

export const USAGE_GROUPS = ['conversation', 'assistant', 'activity', 'model', 'provider', 'request', 'date'] as const;
export type UsageGroup = (typeof USAGE_GROUPS)[number];
export type UsageActivity = 'chat' | 'assistant';
export type UsageRequest = 'reply' | 'title' | 'checkpoint' | 'generate_image' | 'edit_image';
export interface UsageAmount {
  unsplit?: number;
  imageInput?: number;
  imageOutput?: number;
  requests: number;
  priced: number;
  input: number;
  output: number;
  cached: number;
  cost: number | null;
}
export interface UsageBreakdown extends UsageAmount { key: string; label: string; activity?: UsageActivity }
export interface UsageReport {
  total: UsageAmount;
  background: UsageAmount;
  images?: UsageAmount & { failed: number; canceled: number; reported: number; hasInput: boolean; hasOutput: boolean };
  timeline: UsageBreakdown[];
  breakdown: UsageBreakdown[];
  breakdownCount: number;
  choices: Record<'conversation' | 'assistant' | 'model' | 'provider', { key: string; label: string }[]>;
}

export interface UsageReply {
  report?: UsageReport;
  days: DayUsage[];
  statistics: UsageStatistics;
}

/**
 * One chat in the sidebar's search results: its best-matching message, with
 * the match marked between ‹ and ›, and how many of its messages matched.
 */
export interface SearchHitView {
  chatId: string;
  chatTitle: string;
  role: string;
  snippet: string;
  matches: number;
}

/** One automation, as /api/automations lists it. */
export interface AutomationView {
  id: string;
  userId: string | null;
  chatId: string;
  chatTitle: string;
  name: string;
  prompt: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: string | null;
  lastResult: string | null;
  source: string;
  /** Declared in the config file, which alone changes it. */
  fromConfig: boolean;
  createdAt: number;
  updatedAt: number;
}

/** GET /api/automations: the person's automations, and the chats one can post into. */
export interface AutomationsReply {
  automations: AutomationView[];
  chats: { id: string, title: string }[];
}

/** One past run, as GET /api/automations/:id/runs lists it. */
export interface AutomationRunView {
  id: string;
  scheduled_at: number;
  started_at: number | null;
  finished_at: number | null;
  status: string;
  trigger_type: string;
  result: string | null;
  error: string | null;
}

/** POST /api/import: what a backup brought in (server/transfer/backup.ts). */
export interface ImportReply {
  chats: number;
  /** Already here: left as they are. */
  skipped: number;
  folders: number;
  automations: number;
  instructions: 'set' | 'kept' | null;
  /** For the page to apply when themes are kept in the browser (sign-in off). */
  theme: string | null;
  notes: string[];
}

export interface ChatDocument { id: string; filename: string; char_len: number }
export interface ChatImage { referenceOnly?: boolean; filename?: string; mime: string; data?: string; dataBase64?: string; messageId?: number; index?: number }
export interface ChatQueueItem { id: string; kind: string; content: string }
export interface ChatTask { id?: string; title: string; status: string }
export interface ChatOrigin { type: string; name?: string; trigger?: string; cron?: string; timezone?: string; prompt?: string }
export interface StoredChatMessage {
  role: string;
  seq?: number;
  content?: string | null;
  reasoning?: string | null;
  tool_calls?: { id: string; function: { name: string; arguments?: string } }[];
  tool_call_id?: string;
  usage?: Record<string, unknown> | null;
  compacted?: boolean;
  images?: ChatImage[];
  origin?: ChatOrigin | null;
  reactions?: { assistant?: string; user?: string };
  at?: number;
}
export interface ChatHistoryPage { start: number; end: number; hasEarlier: boolean; hasLater: boolean }
/** GET /api/chat/tools (a new chat) and GET, PATCH /api/chats/:id/tools: what it could use, and what it leaves out. */
export interface ChatToolsReply {
  imageEditor?: { label: string; maxReferences: number };
  builtins: { name: string; description: string }[];
  /** Only the servers its model, the person's role and its assistant allow. */
  servers: { name: string; connected: boolean; tools: { name: string; description: string }[] }[];
  prefs: ToolPrefs;
  /** False: its model is set to use no tools at all. */
  modelTools: boolean;
  /** How many tools are switched off for everyone on the MCP page, and so not listed here. */
  offForEveryone: number;
}

export interface ChatDetailReply {
  id: string;
  title: string;
  kind: string | null;
  assistantId: string | null;
  folder: string | null;
  epoch: number;
  messages: StoredChatMessage[];
  page?: ChatHistoryPage;
  running: boolean;
  unreadThrough: number;
  firstUnreadSeq: number | null;
  queued: ChatQueueItem[];
  tasks: ChatTask[];
  documents: ChatDocument[];
}
export interface ChatQuestionsReply { seqs: number[] }
export interface ChatQueueReply { ok: true; items: ChatQueueItem[] }
export interface ChatForkReply { chat: { id: string; title: string; parent_id: string | null }; documents: number }
export interface ChatRenameReply { title: string; pinned: boolean; searchable: boolean }
export interface FoldersReply { folders: string[]; prompts: Record<string, string> }
export interface FolderReply { folder: string }
export interface SearchReply { results: SearchHitView[] }
export interface DocumentLibraryReply {
  documents: (ChatDocument & { mime: string | null; created_at: number; chatId: string; chatTitle: string })[];
}
export interface DocumentUploadReply { document: ChatDocument; chatId: string }
/** `fromConfig`: a file the config names, so not one to delete here. */
export interface CustomThemeView { id: string; name: string; shared: boolean; fromConfig: boolean }
export interface ThemesReply {
  default: string;
  choice: string | null;
  canChoose: boolean;
  canShare: boolean;
  multiUser: boolean;
  custom: CustomThemeView[];
}
export interface ModelChoice { id: string; name: string | null; thinking?: MeReply['thinking'] }
export interface ModelsReply { models: ModelChoice[]; supported: boolean; catalog?: boolean; restricted?: boolean; error?: string }
/** A model as its provider lists it; `image` holds only the settings the provider states. */
export interface ProviderModel {
  id: string;
  name: string | null;
  image?: Partial<Pick<import('./image_models.ts').ImageModel, 'api' | 'generate' | 'maxReferences'>>;
}
export interface ConnectorTestReply { ok: boolean; error?: string; status?: number; models?: number | null; providerModels?: ProviderModel[] }

export interface ChatOutlineReply { questions: { seq: number; text: string | null }[] }
export interface ChatArtifactsReply { images: ChatImage[]; outputs: OutputSummary[] }
