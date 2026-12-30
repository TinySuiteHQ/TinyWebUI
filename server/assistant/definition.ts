/**
 * An assistant's definition as it arrives from outside (the page, a file, the
 * CLI, the manage_assistant tool): checked field by field before it is
 * stored, so a stored one can be trusted to have its shape. Anything unknown
 * is a problem rather than silently dropped, so a typo in a file is named.
 */
import {
  APPROVAL_PRESETS, RETIRED_APPROVAL, AVATAR_COLORS, AVATAR_KINDS, MEMORY_MODES, ASSISTANT_FILE, isCustomColor,
  type AssistantDef, type AssistantAvatar, type AssistantModelSettings
} from '../../shared/assistant.ts';
import { ASSISTANT_MODEL_SCHEMA } from '../../shared/settings.ts';
import { CHECK_IN_TIME, modelsFor, type PolicyConfig } from '../access/policy.ts';
import { findEntry } from '../config/models.ts';
import type { UserRole } from '../store/users.ts';

export const NAME_MAX = 40;
export const DESCRIPTION_MAX = 200;
export const PROMPT_MAX = 20_000;
export const CHECK_IN_PROMPT_MAX = 4_000;
export const TOOLS_MAX = 200;
/** A picture a list can carry: a 128px square comes to a few KB as webp. */
export const IMAGE_MAX = 200_000;
const IMAGE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
// An emoji, maybe with modifiers and joiners: short, and nothing that could be markup.
const EMOJI = /^[^\s<>&"'`\\]{1,16}$/u;

const FIELDS = new Set(['name', 'description', 'avatar', 'prompt', 'model', 'imageModel', 'modelSettings', 'tools', 'approval', 'memory', 'chatSearch', 'searchable', 'replyPass', 'noEmDashes', 'screenshots', 'checkIn']);
// What a file carries around the definition itself.
const FILE_FIELDS = new Set(['format', 'version']);

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * A definition from untrusted input, or what is wrong with it. `partial`
 * checks only the fields present (a PATCH), and the result holds only those.
 */
export function checkDefinition(raw: unknown, { partial = false } = {}): { def: Partial<AssistantDef>; problems: string[] } {
  const problems: string[] = [];
  const def: Partial<AssistantDef> = {};
  if (!isObject(raw)) return { def, problems: ['an assistant must be a JSON object'] };
  for (const key of Object.keys(raw)) if (!FIELDS.has(key) && !FILE_FIELDS.has(key)) problems.push(`"${key}" is not an assistant setting`);
  // A PATCH puts an optional setting back to its default with null (mergeDefinition
  // drops it); for tools, imageModel and checkIn null is a value, read with the field below.
  const cleared = (k: string) => partial && raw[k] === null && k !== 'name' && k !== 'tools' && k !== 'checkIn' && k !== 'imageModel';
  if (partial) for (const k of FIELDS) if (cleared(k)) (def as Record<string, unknown>)[k] = null;
  // null already means all tools, no image model or no check-in. A patch must also be able
  // to remove those explicit choices and resume following workspace defaults.
  const inherit = (k: string) => partial && (k === 'tools' || k === 'checkIn' || k === 'imageModel') && raw[k] === 'inherit';
  if (inherit('imageModel')) def.imageModel = undefined;
  if (inherit('tools')) def.tools = undefined;
  if (inherit('checkIn')) def.checkIn = undefined;
  const has = (k: string) => raw[k] !== undefined && !cleared(k) && !inherit(k);
  const text = (k: 'name' | 'description' | 'prompt' | 'model', max: number) => {
    if (!has(k)) return;
    if (typeof raw[k] !== 'string') { problems.push(`${k} must be text`); return; }
    const v = k === 'prompt' ? raw[k] as string : (raw[k] as string).trim();
    if (v.length > max) problems.push(`${k} is longer than ${max} characters`);
    else def[k] = v;
  };

  if (!partial && !has('name')) problems.push('name is required');
  text('name', NAME_MAX);
  if (has('name') && def.name === '') { problems.push('name cannot be empty'); delete def.name; }
  text('description', DESCRIPTION_MAX);
  text('prompt', PROMPT_MAX);
  text('model', 200);

  if (has('imageModel')) {
    if (raw.imageModel === null || (typeof raw.imageModel === 'string' && /^(?!inherit$)[A-Za-z0-9_-]{1,64}$/.test(raw.imageModel))) def.imageModel = raw.imageModel;
    else problems.push('imageModel must be a catalog id or null');
  }
  if (has('modelSettings')) {
    const settings = raw.modelSettings;
    if (!isObject(settings)) problems.push('modelSettings must be an object');
    else {
      const fields = ASSISTANT_MODEL_SCHEMA.properties;
      for (const [key, value] of Object.entries(settings)) {
        const path = `modelSettings.${key}`;
        if (!Object.hasOwn(fields, key)) { problems.push(`${path} is not an assistant model setting`); continue; }
        const rule = fields[key as keyof AssistantModelSettings];
        if ('enum' in rule) {
          if (!rule.enum.some(v => v === value)) problems.push(`${path} must be one of ${rule.enum.join(', ')}`);
        } else if (typeof value !== 'number' || !Number.isFinite(value) || value < rule.minimum || value > rule.maximum
          || (rule.type === 'integer' && !Number.isInteger(value))) {
          problems.push(`${path} must be a ${rule.type === 'integer' ? 'whole number' : 'number'} from ${rule.minimum} to ${rule.maximum}`);
        }
      }
      // Every key and its value have been checked against the typed schema above.
      if (!problems.length && Object.keys(settings).length) def.modelSettings = settings as AssistantModelSettings;
    }
  }

  if (has('avatar')) {
    const a = raw.avatar;
    if (!isObject(a)) problems.push('avatar must be an object');
    else {
      const out: Partial<AssistantAvatar> = {};
      for (const key of Object.keys(a)) if (!['kind', 'color', 'emoji', 'image'].includes(key)) problems.push(`avatar.${key} is not an avatar setting`);
      if (!(AVATAR_KINDS as readonly unknown[]).includes(a.kind)) problems.push(`avatar.kind must be one of ${AVATAR_KINDS.join(', ')}`);
      else out.kind = a.kind as AssistantAvatar['kind'];
      if (a.color !== undefined) {
        if (isCustomColor(a.color)) out.color = a.color.toLowerCase() as AssistantAvatar['color'];
        else if (!(AVATAR_COLORS as readonly unknown[]).includes(a.color)) problems.push(`avatar.color must be one of ${AVATAR_COLORS.join(', ')}, or a colour like #3fa79c`);
        else out.color = a.color as AssistantAvatar['color'];
      }
      if (out.kind === 'emoji') {
        if (typeof a.emoji !== 'string' || !EMOJI.test(a.emoji)) problems.push('avatar.emoji must be one emoji');
        else out.emoji = a.emoji;
      }
      if (out.kind === 'image') {
        if (typeof a.image !== 'string' || !IMAGE.test(a.image)) problems.push('avatar.image must be a data: URL of a png, jpeg or webp image');
        else if (a.image.length > IMAGE_MAX) problems.push(`avatar.image is larger than ${Math.round(IMAGE_MAX / 1000)} KB; use a smaller picture`);
        else out.image = a.image;
      }
      if (out.kind) def.avatar = out as AssistantAvatar;
    }
  }

  if (has('tools')) {
    const t = raw.tools;
    if (t === null) def.tools = null;
    else if (!Array.isArray(t) || t.some((n) => typeof n !== 'string' || !n.trim() || n.length > 128)) problems.push('tools must be a list of tool or server names, or null for all of them');
    else if (t.length > TOOLS_MAX) problems.push(`tools lists more than ${TOOLS_MAX} names`);
    else def.tools = [...new Set(t.map((n) => n.trim()))];
  }

  if (has('approval')) {
    // A config file, a backup or an exported assistant may still name it.
    if (raw.approval === RETIRED_APPROVAL) def.approval = 'workspace';
    else if (!(APPROVAL_PRESETS as readonly unknown[]).includes(raw.approval)) problems.push(`approval must be one of ${APPROVAL_PRESETS.join(', ')}`);
    else def.approval = raw.approval as AssistantDef['approval'];
  }
  if (has('memory')) {
    if (!(MEMORY_MODES as readonly unknown[]).includes(raw.memory)) problems.push(`memory must be one of ${MEMORY_MODES.join(', ')}`);
    else def.memory = raw.memory as AssistantDef['memory'];
  }
  if (has('chatSearch')) {
    const c = raw.chatSearch;
    if (!isObject(c)) problems.push('chatSearch must be { "chats"?: true or false, "assistants"?: true or false }');
    else {
      const out: NonNullable<AssistantDef['chatSearch']> = {};
      for (const [k, v] of Object.entries(c)) {
        if (k !== 'chats' && k !== 'assistants') problems.push(`chatSearch.${k} is not a chat search setting`);
        else if (typeof v !== 'boolean') problems.push(`chatSearch.${k} must be true or false`);
        else out[k] = v;
      }
      def.chatSearch = out;
    }
  }
  if (has('searchable')) {
    if (typeof raw.searchable !== 'boolean') problems.push('searchable must be true or false');
    else def.searchable = raw.searchable;
  }
  for (const k of ['replyPass', 'noEmDashes', 'screenshots'] as const) {
    if (!has(k)) continue;
    if (raw[k] !== null && typeof raw[k] !== 'boolean') problems.push(`${k} must be true, false, or null for the workspace default`);
    else def[k] = raw[k] as boolean | null;
  }

  if (has('checkIn')) {
    const c = raw.checkIn;
    if (c === null) def.checkIn = null;
    else if (!isObject(c)) problems.push('checkIn must be { "time": "HH:MM", "prompt"?: text }, or null for none');
    else {
      for (const key of Object.keys(c)) if (key !== 'time' && key !== 'prompt') problems.push(`checkIn.${key} is not a check-in setting`);
      if (typeof c.time !== 'string' || !CHECK_IN_TIME.test(c.time)) problems.push('checkIn.time must be a time as HH:MM (24-hour)');
      else if (c.prompt !== undefined && (typeof c.prompt !== 'string' || c.prompt.length > CHECK_IN_PROMPT_MAX)) problems.push(`checkIn.prompt must be text of at most ${CHECK_IN_PROMPT_MAX} characters`);
      else def.checkIn = { time: c.time, ...(typeof c.prompt === 'string' && c.prompt.trim() ? { prompt: c.prompt } : {}) };
    }
  }
  return { def, problems };
}

/**
 * A stored definition with a checked PATCH over it. null means "back to the
 * default", which a stored definition says by leaving the field out; for
 * tools (all of them) and checkIn (none) null is itself the value. chatSearch
 * merges by part: naming one switch must not put the other back to its default.
 */
export function mergeDefinition(current: AssistantDef, patch: Partial<AssistantDef>): AssistantDef {
  const next = { ...current, ...patch } as AssistantDef & Record<string, unknown>;
  if (patch.chatSearch && current.chatSearch) next.chatSearch = { ...current.chatSearch, ...patch.chatSearch };
  for (const k of Object.keys(next)) if (next[k] === undefined || (next[k] === null && k !== 'tools' && k !== 'checkIn' && k !== 'imageModel')) delete next[k];
  return next;
}

/** What `tinywebui assistants export` writes and `create` reads: the definition, marked as one. */
export function toFile(def: AssistantDef): Record<string, unknown> {
  return { format: ASSISTANT_FILE, version: 1, ...def };
}

/** A file's definition, or what is wrong with it. A bare definition (no format line) is accepted too. */
export function fromFile(raw: unknown): { def: Partial<AssistantDef>; problems: string[] } {
  if (isObject(raw) && raw.format !== undefined && raw.format !== ASSISTANT_FILE) {
    return { def: {}, problems: [`not an assistant file (format is "${String(raw.format)}", expected "${ASSISTANT_FILE}")`] };
  }
  if (isObject(raw) && raw.version !== undefined && raw.version !== 1) {
    return { def: {}, problems: [`assistant file version ${String(raw.version)} is newer than this TinyWebUI understands`] };
  }
  return checkDefinition(raw);
}

/**
 * A definition's problems that depend on who sends it: a model must be an
 * enabled one this person may pick (a shared assistant's is the workspace's
 * choice, made with settings), and only someone who may change the workspace
 * takes approval away altogether.
 */
export function accessProblems(def: Partial<AssistantDef>, { cfg, role, canShare, shared }:
  { cfg: PolicyConfig & Parameters<typeof findEntry>[0]; role: UserRole | null | undefined; canShare: boolean; shared: boolean }): string[] {
  const out: string[] = [];
  if (def.model) {
    const entry = findEntry(cfg, def.model);
    const allowed = modelsFor(cfg, role);
    if (!entry) out.push(`model "${def.model}" is not an enabled model in the catalog`);
    else if (!shared && allowed !== '*' && !allowed.includes(entry.id)) out.push(`model "${def.model}" is not one your role may use`);
  }
  if (def.approval === 'never' && !canShare) out.push('approval "never" needs permission to change the workspace');
  return out;
}
