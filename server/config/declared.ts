/**
 * What the config file declares besides settings: themes, assistants and
 * automations, so a deployment can be described whole in its files.
 *
 * A theme is only ever read from its file. Assistants and automations need
 * rows (threads, chats and run history hang off them), so syncDeclared()
 * makes the database follow the file. The file owns those rows: the page and
 * the model show them and cannot change them, and an entry taken out of the
 * file is taken out here. Rows people made themselves are never touched.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { hasAccounts } from '../../shared/settings.ts';
import { fromFile } from '../assistant/definition.ts';
import { validateSchedule } from '../automations/automation.ts';
import { AUTOMATION_SOURCE } from '../store/automations.ts';
import { CONFIG_OWNED } from '../store/assistants.ts';
import { builtInIds, themeCssProblem, THEME_ID, UPLOADED_ID } from './theme_css.ts';
import type { Store } from '../store/index.ts';
import { ASSISTANT_DEFAULT_KEYS, APPROVAL_PRESETS, type AssistantDef } from '../../shared/assistant.ts';

/** `file`: a CSS file, relative to the config file's folder. */
export interface DeclaredTheme { id: string; name: string; file: string }
/** An assistant shared with everyone: an id, and the definition an assistant file holds. */
export type DeclaredAssistant = { id: string } & AssistantDef;
export interface DeclaredAutomation {
  id: string; name: string; prompt: string; cron: string;
  /** IANA zone; default the config's `timezone`, else the server's. */
  timezone?: string;
  enabled?: boolean;
  /** With accounts: whose it is, by email or gateway user id. */
  user?: string;
}
export interface Declared { themes: DeclaredTheme[]; assistants: DeclaredAssistant[]; automations: DeclaredAutomation[] }

/** An entry's stable handle: rows are found again by it, so renaming one keeps its chats. */
export const DECLARED_ID = THEME_ID;
// Set apart from the ids the app makes, so no entry can name someone's own row.
const rowId = (id: string) => `cfg-${id}`;

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const zoneOf = (a: Pick<DeclaredAutomation, 'timezone'>, cfg: { timezone?: string }) =>
  a.timezone || cfg.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/** Every entry of a list with its place, and what is wrong with the list or an id. */
function entries(cfg: Record<string, unknown>, key: keyof Declared, out: string[]): { at: string; e: Record<string, unknown> }[] {
  const list = cfg[key];
  if (list === undefined || !Array.isArray(list)) return []; // configProblems() names a wrong type
  const seen = new Set<unknown>();
  return list.flatMap((e: unknown, i) => {
    const at = `${key}[${i}]`;
    if (!isObject(e)) { out.push(`${at} must be an object`); return []; }
    if (typeof e.id !== 'string' || !DECLARED_ID.test(e.id)) out.push(`${at}.id must be lowercase letters, digits and dashes (at most 64)`);
    else if (seen.has(e.id)) out.push(`${at}.id "${e.id}" is used twice`);
    seen.add(e.id);
    return [{ at, e }];
  });
}

function unknownKeys(at: string, e: object, known: string[], out: string[]) {
  for (const k of Object.keys(e)) if (!known.includes(k)) out.push(`unknown setting "${at}.${k}"`);
}

/** What is wrong with the declarations as written; the CSS files themselves are themeFileProblems()'s. */
export function declaredProblems(cfg: Record<string, unknown>): string[] {
  const out: string[] = [];
  const text = (at: string, e: Record<string, unknown>, k: string, max: number) => {
    const v = e[k];
    if (typeof v !== 'string' || !v.trim() || v.length > max) out.push(`${at}.${k} must be text of 1-${max} characters`);
  };
  for (const { at, e } of entries(cfg, 'themes', out)) {
    unknownKeys(at, e, ['id', 'name', 'file'], out);
    text(at, e, 'name', 60);
    text(at, e, 'file', 1000);
    if (typeof e.id === 'string' && UPLOADED_ID.test(e.id)) out.push(`${at}.id "${e.id}" looks like an uploaded theme's; choose another`);
  }
  if (isObject(cfg.assistantDefaults)) {
    const defaults = cfg.assistantDefaults;
    for (const key of Object.keys(defaults)) {
      if (!ASSISTANT_DEFAULT_KEYS.some(k => k === key)) out.push(`unknown setting "assistantDefaults.${key}"`);
    }
    const checked = fromFile({ name: 'Defaults', ...defaults });
    out.push(...checked.problems.map(p => `assistantDefaults.${p}`));
    if (defaults.approval !== undefined && !APPROVAL_PRESETS.some(v => v === defaults.approval)) out.push('assistantDefaults.approval must be a current preset');
    if (Array.isArray(defaults.tools) && defaults.tools.some(t => typeof t === 'string' && t.trim() !== t)) out.push('assistantDefaults.tools names must be trimmed');
  }
  for (const { at, e: { id: _, ...def } } of entries(cfg, 'assistants', out)) {
    out.push(...fromFile(def).problems.map((p) => `${at}: ${p}`));
  }
  const accounts = hasAccounts(cfg.authMode);
  for (const { at, e } of entries(cfg, 'automations', out)) {
    unknownKeys(at, e, ['id', 'name', 'prompt', 'cron', 'timezone', 'enabled', 'user'], out);
    text(at, e, 'name', 120);
    text(at, e, 'prompt', 12000);
    if (e.enabled !== undefined && typeof e.enabled !== 'boolean') out.push(`${at}.enabled must be true or false`);
    if (accounts) { if (typeof e.user !== 'string' || !e.user.trim()) out.push(`${at}.user must say whose it is: an email or gateway user id`); }
    else if (e.user !== undefined) out.push(`${at}.user has no meaning without accounts (authMode)`);
    if (e.timezone !== undefined && typeof e.timezone !== 'string') out.push(`${at}.timezone must be an IANA timezone`);
    else if (typeof e.cron !== 'string' || !e.cron.trim()) out.push(`${at}.cron must be a cron schedule`);
    else try { validateSchedule(e.cron, zoneOf(e as Pick<DeclaredAutomation, 'timezone'>, cfg)); } catch (err) { out.push(`${at}: ${err.message}`); }
  }
  return out;
}

/** A declared theme's CSS, read per call so an edit shows on the next load. Throws with the reason it cannot be used. */
export function readDeclaredTheme(theme: DeclaredTheme, dir: string): string {
  const css = readFileSync(resolve(dir, theme.file), 'utf8');
  const problem = themeCssProblem(css);
  if (problem) throw new Error(problem);
  return css;
}

/** What is wrong with the files `themes` names, and ids a shipped theme already has. */
export function themeFileProblems(themes: DeclaredTheme[], dir: string): string[] {
  const taken = themes.length ? builtInIds() : new Set<string>();
  return themes.flatMap((t, i) => {
    if (taken.has(t.id)) return [`themes[${i}].id "${t.id}" is a built-in theme's`];
    try { readDeclaredTheme(t, dir); return []; } catch (err) { return [`themes[${i}].file ${t.file}: ${err.message}`]; }
  });
}

/**
 * Makes the config-owned rows match a valid config. Safe to call again at any
 * time: what already matches is not written. `waiting` names automations
 * whose owner has no account yet; a later call picks them up.
 */
export function syncDeclared(store: Store, cfg: Omit<Declared, 'themes'> & { timezone?: string }): { changed: boolean; waiting: string[] } {
  let changed = false;
  const waiting: string[] = [];

  const assistants = new Map(store.assistants.fromConfig().map((a) => [a.id, a]));
  for (const { id, ...raw } of cfg.assistants) {
    const def = fromFile(raw).def as AssistantDef; // checked by declaredProblems()
    const have = assistants.get(rowId(id));
    assistants.delete(rowId(id));
    if (!have) store.assistants.create(def, { id: rowId(id), shared: true, builtin: CONFIG_OWNED }, null);
    else if (JSON.stringify(have.def) !== JSON.stringify(def)) store.assistants.update(have.id, def);
    else continue;
    changed = true;
  }
  for (const id of assistants.keys()) { store.assistants.delete(id); changed = true; }

  const automations = new Map(store.automations.listAll().filter((a) => a.source === AUTOMATION_SOURCE.CONFIG).map((a) => [a.id, a]));
  for (const a of cfg.automations) {
    const id = rowId(a.id);
    const owner = a.user ? store.users.byEmail(a.user.trim().toLowerCase()) ?? store.users.byExternalId(a.user.trim()) : null;
    // Its account is gone or not made yet: any row left is dropped below.
    if (a.user && !owner) { waiting.push(a.id); continue; }
    const userId = owner?.id ?? null;
    let have = automations.get(id);
    // Handed to someone else: their run history and chat are not the new owner's to see.
    if (have && have.userId !== userId) { store.automations.delete(id, have.userId); have = undefined; }
    automations.delete(id);
    const want = { name: a.name.trim(), prompt: a.prompt.trim(), enabled: a.enabled !== false };
    const zone = zoneOf(a, cfg);
    if (!have) {
      const chat = store.chats.create({ title: want.name }, userId)!;
      store.automations.create({ ...want, ...validateSchedule(a.cron, zone), id, chatId: chat.id, source: AUTOMATION_SOURCE.CONFIG }, userId);
    } else {
      const moved = have.cron !== a.cron.trim() || have.timezone !== zone;
      if (!moved && have.name === want.name && have.prompt === want.prompt && have.enabled === want.enabled) continue;
      store.automations.update(id, { ...want, ...(moved ? validateSchedule(a.cron, zone) : {}) }, userId);
    }
    changed = true;
  }
  for (const a of automations.values()) { store.automations.delete(a.id, a.userId); changed = true; }
  return { changed, waiting };
}
