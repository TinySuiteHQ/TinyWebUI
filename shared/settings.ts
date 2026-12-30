/**
 * The values of the settings that are a choice from a fixed list. The server
 * validates against these (config/config.ts, config/models.ts, the schema in
 * cli.ts) and the harness acts on them; the page's settings editor labels
 * each one, typed against these lists, so a value added here will not compile
 * on the page until it has a label there.
 */
export const CACHE_MODES = Object.freeze(['auto', 'implicit', 'explicit', 'rolling', 'off'] as const);
export const CACHE_TTLS = Object.freeze(['5m', '1h'] as const);
export const REASONING_REPLAYS = Object.freeze(['auto', 'omit', 'reasoning_content', 'reasoning_details'] as const);
/**
 * How hard a model thinks before it answers, on one scale whatever the
 * provider calls it. Each is sent as its own name (off as "none"), unless a
 * model's thinking.values names the word its API wants instead.
 */
export const THINKING_LEVELS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const);
/** A level, or `provider`: send nothing, so the provider's own default applies. */
export const THINKING_CHOICES = Object.freeze(['provider', ...THINKING_LEVELS] as const);
/** Which request field carries the level; see thinkingStyle in server/harness/provider.ts. */
export const THINKING_SENDS = Object.freeze(['auto', 'effort', 'openrouter', 'anthropic', 'switch'] as const);
/** The sends that carry no word for a level (a token budget, an on/off switch), so a model's thinking.values means nothing there. */
export const WORDLESS_SENDS: readonly string[] = Object.freeze(['anthropic', 'switch']);
/** A word an API takes for a level (thinking.values): plain, so it reads the same in a file and on the wire. */
export const THINKING_WORD = /^[A-Za-z0-9_-]{1,40}$/;
/** The word a level is sent as when its model names none: its own name, and off as "none". */
export const levelWord = (level: string): string => (level === 'off' ? 'none' : level);

/**
 * How people sign in. 'local' is one person with no sign-in; the rest have
 * accounts. Behind 'trusted-header' a gateway signs people in, with 'oidc'
 * TinyWebUI does it against an OpenID Connect provider: in both the identity
 * comes from outside (an external id, matched by bootstrapAdmins and
 * access.users).
 */
export const AUTH_MODES = Object.freeze(['local', 'multiuser', 'trusted-header', 'oidc'] as const);
export type AuthMode = typeof AUTH_MODES[number];

/**
 * What each mode is, in one table typed against every mode, so a new one
 * will not compile until each of these is decided for it.
 *  accounts  people with accounts of their own: roles, per-person models and data
 *  external  the identity comes from outside (an external id); passwords are the provider's
 *  sessions  TinyWebUI keeps the session (its own cookie), rather than a gateway vouching per request
 */
const AUTH_MODE_TRAITS: Record<AuthMode, { accounts: boolean, external: boolean, sessions: boolean }> = {
  local: { accounts: false, external: false, sessions: false },
  multiuser: { accounts: true, external: false, sessions: true },
  'trusted-header': { accounts: true, external: true, sessions: false },
  oidc: { accounts: true, external: true, sessions: true }
};
const traits = (mode: unknown) => (AUTH_MODES as readonly unknown[]).includes(mode) ? AUTH_MODE_TRAITS[mode as AuthMode] : null;
export const hasAccounts = (mode: unknown): boolean => traits(mode)?.accounts === true;
export const externalIdentity = (mode: unknown): boolean => traits(mode)?.external === true;
export const ownSessions = (mode: unknown): boolean => traits(mode)?.sessions === true;

/** When a tool call waits for the person's allow / deny; see server/config/approval.ts. */
export const TOOL_APPROVALS = Object.freeze(['writes', 'all', 'off'] as const);

/**
 * What a role may set for its own people (access.roles.<name>.settings), over
 * the global value and a model's own. Blank inherits. The server validates
 * these (access/policy.ts) and the role editor labels each one.
 */
export const ROLE_SETTINGS = Object.freeze(['systemPrompt', 'model', 'temperature', 'maxTokens', 'maxToolRounds', 'askUserTimeoutSeconds', 'toolApproval'] as const);
export type RoleSettingKey = typeof ROLE_SETTINGS[number];

/**
 * What a role may set for one model (access.roles.<name>.modelSettings.<model id>),
 * over the role's own settings: the ones that are about how a turn runs. The
 * default model and the question timeout belong to the person, not the model.
 */
export const ROLE_MODEL_SETTINGS = Object.freeze(['systemPrompt', 'temperature', 'maxTokens', 'maxToolRounds', 'toolApproval'] as const satisfies readonly RoleSettingKey[]);
export type RoleModelSettingKey = typeof ROLE_MODEL_SETTINGS[number];

export type CacheMode = typeof CACHE_MODES[number];
export type CacheTtl = typeof CACHE_TTLS[number];
export type ReasoningReplay = typeof REASONING_REPLAYS[number];
export type ThinkingLevel = typeof THINKING_LEVELS[number];
export type ThinkingChoice = typeof THINKING_CHOICES[number];
export type ThinkingSend = typeof THINKING_SENDS[number];
export type ToolApproval = typeof TOOL_APPROVALS[number];

// These overrides belong to both model editors. Reasoning effort is resolved
// separately against the levels offered by the active catalog entry.
export const MODEL_NUMBERS = {
  temperature: { type: 'number', minimum: 0, maximum: 2 },
  maxTokens: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  maxToolRounds: { type: 'integer', minimum: 1, maximum: 50 }
} as const;
export const MODEL_SELECTS = {
  cacheMode: { enum: CACHE_MODES },
  cacheTtl: { enum: CACHE_TTLS },
  reasoningReplay: { enum: REASONING_REPLAYS }
} as const;
export const ASSISTANT_MODEL_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: { ...MODEL_NUMBERS, thinking: { enum: THINKING_CHOICES }, ...MODEL_SELECTS }
} as const;

type ModelRules = typeof ASSISTANT_MODEL_SCHEMA.properties;
export type AssistantModelSettings = {
  [K in keyof ModelRules]?: ModelRules[K] extends { enum: readonly (infer V)[] } ? V : number
};
export type CommonModelKey = keyof typeof MODEL_NUMBERS | keyof typeof MODEL_SELECTS;
// The object is built only from the two fixed lists above.
export const COMMON_MODEL_KEYS = Object.keys({ ...MODEL_NUMBERS, ...MODEL_SELECTS }) as CommonModelKey[];
