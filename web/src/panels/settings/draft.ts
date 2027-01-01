/**
 * The settings draft: the Models, Model defaults and Chat behaviour pages all
 * edit this one object, so moving between them loses nothing and one Save
 * writes it all. Built from
 * /api/config, turned back into a config patch on save. Keys are write-only:
 * a blank key field means "keep it".
 */
import type { ImageModel } from '../../../../shared/image_models.ts';
import type { AssistantWorkspaceDefaults } from '../../../../shared/assistant.ts';
import { newId } from '../../core/id.ts';
import * as SETTING from '../../../../shared/settings.ts';
import { CACHE_MODES, CACHE_TTLS, REASONING_REPLAY, MODEL_NUMBER_FIELDS, MODEL_SELECT_FIELDS, options } from '../../chat/composer/model_options.ts';
import { LEVEL_NAMES } from '../../chat/composer/levels.ts';
import type { ConfigReply, ConnectorView, ModelEntryView } from '../../../../shared/api.ts';

/** What a Save posts to /api/config: the keys that change, each as the server checks it. */
export type ConfigPatch = Record<string, unknown>;

export { CACHE_MODES, CACHE_TTLS, REASONING_REPLAY };
export const LEVELS = options(SETTING.THINKING_CHOICES, LEVEL_NAMES);
export const TOOL_APPROVALS = options(SETTING.TOOL_APPROVALS, { writes: 'MCP tools that write', all: 'Every MCP tool call', off: 'Never ask' });
// How the level reaches the provider; 'auto' guesses from the endpoint (thinkingStyle in harness/provider.ts).
export const SENDS = options(SETTING.THINKING_SENDS, {
  auto: 'Auto: guess from the endpoint',
  effort: 'reasoning_effort (OpenAI, Gemini, Ollama, vLLM)',
  openrouter: 'reasoning.effort (OpenRouter)',
  anthropic: 'thinking budget (Anthropic)',
  switch: 'enable_thinking on/off (Qwen-style local templates)'
});

/**
 * The settings a model may override. Each inherits the global value of the
 * same key (on "Model defaults") while blank.
 */
export type OverrideSpec = { key: 'systemPrompt' | SETTING.CommonModelKey | 'extraBody', section: string, label: string, type: 'textarea' | 'number' | 'select' | 'json', note?: string, attrs?: Record<string, number | string>, options?: [string, string][] };
export const OVERRIDES: OverrideSpec[] = [
  { key: 'systemPrompt', section: 'Prompt', label: 'System prompt', type: 'textarea', note: 'Replaces the default prompt for this model.' },
  ...MODEL_NUMBER_FIELDS, ...MODEL_SELECT_FIELDS,
  { key: 'extraBody', section: 'Advanced', label: 'Extra request body (JSON)', type: 'json', note: 'Merged over the default body.' }
];
export const SECTIONS = ['Prompt', 'Sampling', 'Tools', 'Caching', 'Advanced'];

export type ConnectorDraft = {
  key: string, id: string, savedId: string, label: string, baseUrl: string,
  apiKey: string, clearKey: boolean, hasApiKey: boolean, keyHint: string
};
export type ModelDraft = {
  key: string, id: string, label: string, description: string, model: string, connector: string,
  enabled: boolean, images: boolean, tools: boolean,
  /** Tokens, as typed; blank reads it from the endpoint. */
  contextWindow: string,
  /** The MCP servers it is offered; null for all of them, which is not the same as listing each. */
  mcpServers: string[] | null,
  overrides: Record<string, string>,
  /** values: the word each level is sent as, '' for its own name. */
  thinking: { level: string, send: string, picks: string[], values: Record<string, string> }
};

/** The form fields, kept as the strings their inputs hold until a patch is built. */
export type Form = Record<string, string>;

export type Draft = {
  form: Form,
  imageGeneration: import('../../../../shared/image_models.ts').ImageGenerationConfig,
  assistantDefaults: AssistantWorkspaceDefaults,
  connectors: ConnectorDraft[],
  models: ModelDraft[],
  /** Whether the top-level endpoint serves anything (set in code or the environment). */
  defaultEndpoint: boolean,
  defaultKey: { set: boolean, hint: string }
};

// Resolve the old default before removing it. A provider ID may be shared
// by entries on different connections, and an internal ID takes precedence.
export function removeModel(d: Draft, entry: ModelDraft | ImageModel) {
  if ('overrides' in entry) {
    const id = d.form.model.trim();
    const enabled = d.models.filter(m => m.enabled && m.id.trim());
    const current = enabled.find(m => m.id.trim() === id)
      ?? enabled.find(m => m.model && m.model.trim() === id) ?? enabled[0];
    d.models = d.models.filter(m => m !== entry);
    if (current === entry) d.form.model = enabled.find(m => m !== entry)?.id.trim() ?? '';
  } else {
    const g = d.imageGeneration;
    g.models = g.models?.filter(m => m !== entry);
    if (g.defaultModel && g.defaultModel === entry.id) {
      g.defaultModel = g.models?.find(m => m.enabled !== false && m.id.trim())?.id ?? '';
    }
  }
}

const str = (v: unknown, fallback = '') => (v == null ? fallback : String(v));

export function connectorDraft(c: Partial<ConnectorView> = {}): ConnectorDraft {
  return { key: newId(), id: c.id || '', savedId: c.id || '', label: c.label || '', baseUrl: c.baseUrl || '', apiKey: '', clearKey: false, hasApiKey: Boolean(c.hasApiKey), keyHint: c.keyHint || '' };
}

export function modelDraft(m: Partial<ModelEntryView> = {}): ModelDraft {
  const overrides: Record<string, string> = {};
  for (const spec of OVERRIDES) {
    const v = m[spec.key];
    overrides[spec.key] = v == null ? '' : spec.type === 'json' ? JSON.stringify(v, null, 2) : String(v);
  }
  const t = m.thinking;
  return {
    key: newId(), id: m.id || '', label: m.label || '', description: m.description || '', model: m.model || '', connector: m.connector || '',
    enabled: m.enabled !== false,
    // On unless switched off. An older entry's tags without `vision` meant
    // images off, and still do (takesImages in config/models.ts).
    images: m.images ?? !(m.tags?.length && !m.tags.includes('vision')),
    tools: m.tools !== false,
    contextWindow: m.contextWindow ? String(m.contextWindow) : '',
    mcpServers: Array.isArray(m.mcpServers) ? [...m.mcpServers] : null,
    overrides,
    // A model without thinking settings starts with Default ticked, so offering
    // a level keeps it; a saved fixed level (no choices) stays fixed.
    thinking: { level: t?.default || 'provider', send: t?.send || 'auto', picks: t ? [...(t.choices || [])] : ['provider'], values: { ...t?.values } }
  };
}

export function fromConfig(cfg: ConfigReply): Draft {
  const form: Form = {
    systemPrompt: str(cfg.systemPrompt),
    model: str(cfg.model),
    temperature: str(cfg.temperature),
    maxTokens: str(cfg.maxTokens),
    maxToolRounds: str(cfg.maxToolRounds),
    askUserTimeoutSeconds: str(cfg.askUserTimeoutSeconds, '120'),
    progressUpdates: String(cfg.progressUpdates === true),
    cacheTtl: str(cfg.cacheTtl, '5m'),
    compactThreshold: str(cfg.compactThreshold, '0'),
    keepTurns: str(cfg.keepTurns, '2'),
    maxInlineChars: str(cfg.maxInlineChars, '0'),
    maxTurnChars: str(cfg.maxTurnChars, '0'),
    compactMinSaved: str(cfg.compactMinSaved, '0'),
    maxHistoryTokens: str(cfg.maxHistoryTokens, '0'),
    cacheMode: str(cfg.cacheMode, 'auto'),
    timezone: str(cfg.timezone),
    baseUrl: str(cfg.baseUrl),
    apiKey: '',
    llmCompaction: String(cfg.llmCompaction !== false),
    autoTitle: String(cfg.autoTitle !== false),
    compactionMaxTokens: str(cfg.compactionMaxTokens, '8192'),
    expandCharBudget: str(cfg.expandCharBudget, '8000'),
    cache: String(cfg.cache !== false),
    reasoningReplay: str(cfg.reasoningReplay, 'auto'),
    extraBody: Object.keys(cfg.extraBody || {}).length ? JSON.stringify(cfg.extraBody, null, 2) : '',
    assistantEnabled: String(cfg.assistantEnabled !== false),
    assistantModel: str(cfg.assistantModel),
    assistantPrompt: str(cfg.assistantPrompt),
    assistantReplyPass: String(cfg.assistantReplyPass !== false),
    assistantNoEmDashes: String(cfg.assistantNoEmDashes !== false),
    assistantScreenshots: String(cfg.assistantScreenshots !== false),
    assistantCheckIn: str(cfg.assistantCheckIn, '09:00'),
    chatSearchAssistants: String(cfg.chatSearchAssistants === true)
  };
  return {
    form,
    imageGeneration: JSON.parse(JSON.stringify(cfg.imageGeneration ?? {})),
    assistantDefaults: { ...cfg.assistantDefaults },
    connectors: (cfg.connectors || []).map(connectorDraft),
    models: (cfg.models || []).map(modelDraft),
    defaultEndpoint: Boolean(cfg.usesDefaultEndpoint),
    defaultKey: { set: Boolean(cfg.hasApiKey), hint: cfg.keyHint || '' }
  };
}

// A number input's v-model holds a number once typed in, a string before: read both.
const text = (v: unknown) => (v == null ? '' : String(v));
const num = (v: unknown) => (text(v).trim() === '' ? null : Number(v));

function readConnector(c: ConnectorDraft) {
  if (!c.id.trim()) throw new Error('Enter a connection ID in Connections & models.');
  try {
    if (!/^https?:$/.test(new URL(c.baseUrl).protocol)) throw new Error();
  } catch { throw new Error('Enter an API base URL starting with http:// or https:// for ' + c.id + '.'); }
  return {
    id: c.id.trim(),
    ...(c.label.trim() ? { label: c.label.trim() } : {}),
    baseUrl: c.baseUrl.trim(),
    // undefined keeps the stored key on the server; null clears it.
    ...(c.apiKey ? { apiKey: c.apiKey } : c.clearKey ? { apiKey: null } : {})
  };
}

/** The levels a model offers: every ticked one, and its default always. */
export const pickedLevels = (t: ModelDraft['thinking']) => LEVELS.map(([v]) => v).filter((v) => t.picks.includes(v) || v === t.level);

/** Whether a level is sent as a word, so a model may name its own. */
export const sendsWords = (send: string) => !SETTING.WORDLESS_SENDS.includes(send);
export const ownWord = SETTING.levelWord;

function readThinking(t: ModelDraft['thinking']) {
  const choices = pickedLevels(t);
  // Only the provider's default: nothing to pick or send, so no settings at all.
  if (choices.every((v) => v === 'provider')) return undefined;
  // Only for the levels it offers, and only a word that differs from the level's own.
  const values = Object.fromEntries(choices.flatMap((v) => {
    const word = (t.values[v] || '').trim();
    if (!word || word === ownWord(v) || !sendsWords(t.send)) return [];
    if (!SETTING.THINKING_WORD.test(word)) throw new Error(`what "${v}" sends must be one word of letters, digits, - or _ (at most 40)`);
    return [[v, word]];
  }));
  return {
    default: t.level, ...(choices.length > 1 ? { choices } : {}), ...(t.send !== 'auto' ? { send: t.send } : {}),
    ...(Object.keys(values).length ? { values } : {})
  };
}

function readModel(m: ModelDraft) {
  const name = m.id.trim();
  if (!name) throw new Error('Enter an internal model ID in Connections & models.');
  const out: ConfigPatch = {
    id: name,
    ...(m.label.trim() ? { label: m.label.trim() } : {}),
    ...(m.description.trim() ? { description: m.description.trim() } : {}),
    ...(m.model.trim() ? { model: m.model.trim() } : {}),
    ...(m.connector ? { connector: m.connector } : {})
  };
  if (!m.images) out.images = false;
  if (!m.tools) out.tools = false;
  if (m.mcpServers) out.mcpServers = [...m.mcpServers];
  if (!m.enabled) out.enabled = false;
  const window = text(m.contextWindow).trim().replace(/[_,\s]/g, '');
  if (window) {
    const n = Number(window);
    if (!(Number.isInteger(n) && n >= 1)) throw new Error(`model "${name}" Context window must be a whole number of tokens`);
    out.contextWindow = n;
  }
  for (const spec of OVERRIDES) {
    const raw = text(m.overrides[spec.key]).trim();
    if (raw === '') continue;
    if (spec.type === 'number') out[spec.key] = Number(raw);
    else if (spec.type === 'json') {
      let v;
      try { v = JSON.parse(raw); } catch (err) { throw new Error(`model "${name}" ${spec.label}: ${err.message}`); }
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`model "${name}" ${spec.label} must be a JSON object`);
      out[spec.key] = v;
    } else out[spec.key] = spec.key === 'systemPrompt' ? m.overrides[spec.key] : raw;
  }
  const think = readThinking(m.thinking);
  if (think) out.thinking = think;
  return out;
}

/** The config patch the draft holds. Throws on bad JSON. */
export function buildPatch(d: Draft, { admin, lockedKeys }: { admin: boolean, lockedKeys: Set<string> }): ConfigPatch {
  const f = d.form;
  const patch: ConfigPatch = {
    systemPrompt: f.systemPrompt,
    model: (f.model || '').trim(),
    temperature: num(f.temperature),
    maxTokens: num(f.maxTokens),
    maxToolRounds: Number(f.maxToolRounds) || 12,
    askUserTimeoutSeconds: Math.max(0, Math.round(Number(f.askUserTimeoutSeconds) || 0)),
    progressUpdates: f.progressUpdates === 'true',
    cacheTtl: f.cacheTtl,
    compactThreshold: Number(f.compactThreshold) || 0,
    keepTurns: Number(f.keepTurns) || 2,
    maxInlineChars: Number(f.maxInlineChars) || 0,
    maxTurnChars: Number(f.maxTurnChars) || 0,
    compactMinSaved: Number(f.compactMinSaved) || 0,
    maxHistoryTokens: Number(f.maxHistoryTokens) || 0,
    cacheMode: f.cacheMode,
    // toolApproval is not here: the MCP page saves it as it changes, and a
    // stale copy in the draft would undo that on the next Save.
    timezone: f.timezone
  };
  if (admin) {
    const catalog = { connectors: d.connectors.map(readConnector), models: d.models.map(readModel) };
    // A default that is no longer an enabled entry (renamed, removed, or none
    // picked yet) becomes the first enabled one, as the server would read it.
    const on = catalog.models.filter((m) => m.enabled !== false);
    const first = on[0];
    if (first && !on.some((m) => m.id === patch.model || (m.model || m.id) === patch.model)) patch.model = first.id;
    Object.assign(patch, {
      // The top-level endpoint only while it is shown; saving it otherwise
      // would bring the card back with nothing on it.
      ...(d.defaultEndpoint ? { baseUrl: (f.baseUrl || '').trim(), ...(f.apiKey ? { apiKey: f.apiKey } : {}) } : {}),
      llmCompaction: f.llmCompaction === 'true',
      autoTitle: f.autoTitle === 'true',
      compactionMaxTokens: Number(f.compactionMaxTokens) || 8192,
      expandCharBudget: Number(f.expandCharBudget) || 0,
      cache: f.cache === 'true',
      reasoningReplay: f.reasoningReplay,
      extraBody: (f.extraBody || '').trim() ? JSON.parse(f.extraBody || "{}") : {},
      // Tiny assistant (panels/tiny): the workspace's, so an admin's like the catalog.
      imageGeneration: d.imageGeneration,
      assistantDefaults: d.assistantDefaults,
      assistantEnabled: f.assistantEnabled === 'true',
      assistantModel: (f.assistantModel || '').trim(),
      // Kept as typed, like systemPrompt; only blank means the built-in.
      assistantPrompt: (f.assistantPrompt || '').trim() ? f.assistantPrompt : '',
      assistantReplyPass: f.assistantReplyPass === 'true',
      assistantNoEmDashes: f.assistantNoEmDashes === 'true',
      assistantScreenshots: f.assistantScreenshots === 'true',
      assistantCheckIn: (f.assistantCheckIn || '').trim(),
      chatSearchAssistants: f.chatSearchAssistants === 'true',
      ...catalog
    });
  }
  for (const k of lockedKeys) delete patch[k];
  return patch;
}

/**
 * What a Save sends: only the keys this draft changed since its page opened
 * (`base`, the patch the config made then). Sending the whole form would put
 * back every key someone else changed meanwhile, in another tab, as another
 * admin, or in the config file. `latest` is the config as it is now: a key
 * both sides changed, to different values, is a clash, which the caller shows
 * before overwriting it.
 */
export function changedPatch(next: ConfigPatch, base: ConfigPatch, latest: ConfigPatch): { patch: ConfigPatch, clashes: string[] } {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const patch: ConfigPatch = {};
  const clashes: string[] = [];
  // Only keys the draft sends: one it leaves out (an API key never typed, the
  // endpoint while its card is hidden) means "keep", as it always did.
  for (const key of Object.keys(next)) {
    if (same(next[key], base[key])) continue;
    if (!same(latest[key], base[key]) && !same(latest[key], next[key])) clashes.push(key);
    patch[key] = next[key];
  }
  return { patch, clashes };
}

/** A config key as words, for a message that names it: compactThreshold -> "compact threshold". */
export const keyWords = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
