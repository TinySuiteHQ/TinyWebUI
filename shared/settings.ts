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
