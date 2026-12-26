/**
 * One entry of mcp.json, changed field by field: what the MCP page's form
 * (routes/mcp.ts) and the manage_mcp tool both do to a server, with the same
 * checks. Two rules hold for either:
 *
 * - A credential is written but never read back. What is shown in its place is
 *   a mask, and an edit names only what it changes, so a value nobody can see
 *   is kept rather than overwritten with its mask.
 * - Whatever an edit does not name is left as it was, known field or not:
 *   mcp.json is someone's file, and this is not the only thing that writes it.
 */
import { createHash } from 'node:crypto';
import { hasRef } from './refs.ts';
import type { McpServerSpec, McpServers } from './config.ts';

export const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const HEADER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// A value that is only a reference to the environment holds no secret, so it
// may be shown. Anything else about a header or env value is hidden.
export const REF_ONLY = /^(?:(?:Bearer|Basic|Token)\s+)?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
export const SECRETISH = /key|token|secret|pass|auth|bearer|credential/i;
export const HIDDEN = '<hidden>';

export const MAX_SERVERS = 30;
const MAX_ENTRIES = 20;
const MAX_ARGS = 50;
const MAX_VALUE = 4000;

/* ---------- the file ---------- */

/** The server map in mcp.json's text, whether under "mcpServers" or bare. Throws when it is not valid JSON. */
export function serversIn(text: string): McpServers {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (err) { throw new Error(`mcp.json is not valid JSON (${err.message})`); }
  if (!isMap(parsed)) throw new Error('mcp.json must hold an object');
  return (parsed.mcpServers || parsed) as McpServers;
}

/** mcp.json's text with its server map replaced, and anything else in the file kept. */
export function withServers(text: string, servers: McpServers): string {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  return JSON.stringify(parsed.mcpServers ? { ...parsed, mcpServers: servers } : servers, null, 2);
}

/** Names one state of the file, so a save can tell that someone else saved in between. */
export const revisionOf = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);

/* ---------- what may be shown ---------- */

/** Arguments, with the value of anything that looks like a credential flag hidden. */
export function maskArgs(args: unknown[] = []): string[] {
  let afterSecretFlag = false;
  return args.map((a) => {
    const s = String(a);
    const inline = /^(--?[\w-]+)=([\s\S]*)$/.exec(s);
    if (inline) return SECRETISH.test(inline[1]!) && !REF_ONLY.test(inline[2]!) ? `${inline[1]}=${HIDDEN}` : s;
    const isFlag = /^--?[\w-]+$/.test(s);
    const hide = afterSecretFlag && !isFlag && !REF_ONLY.test(s);
    afterSecretFlag = isFlag && SECRETISH.test(s);
    return hide ? HIDDEN : s;
  });
}

/** A URL without credentials: userinfo, query values and token-length path segments are hidden. */
export function maskUrl(raw: unknown): string {
  let u;
  try { u = new URL(raw as string); } catch { return HIDDEN; }
  const plain = (seg: string) => { try { return decodeURIComponent(seg); } catch { return seg; } };
  const path = u.pathname.split('/').map((seg) => (seg.length >= 20 && !REF_ONLY.test(plain(seg)) ? HIDDEN : seg)).join('/');
  const query = [...u.searchParams].map(([k, v]) => `${k}=${REF_ONLY.test(v) ? v : HIDDEN}`).join('&');
  return `${u.protocol}//${u.host}${path}${query ? `?${query}` : ''}`;
}

/** The URL as it may be shown, and whether that is all of it. */
export function urlForForm(raw: string): { url: string; hidden: boolean } {
  // Built on a reference ("${BASE}/mcp"), it does not parse until that is filled in.
  if (hasRef(raw) && /^\$\{[^}]+\}[\w./-]*$/.test(raw)) return { url: raw, hidden: false };
  const url = maskUrl(raw);
  let login = false;
  try { const u = new URL(raw); login = Boolean(u.username || u.password); } catch { /* masked whole */ }
  return login || url.includes(HIDDEN) ? { url, hidden: true } : { url: raw, hidden: false };
}

/**
 * An environment value the form may show: a plain setting, so that an address
 * or a switch can be read and corrected. Anything named or shaped like a
 * credential is not.
 */
export function plainEnv(name: string, value: string): boolean {
  if (REF_ONLY.test(value)) return true;
  if (SECRETISH.test(name)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return !urlForForm(value).hidden;
  return !/[A-Za-z0-9_+=-]{20,}/.test(value);
}

/** Every literal secret value in a spec, so an error message that quotes one can be cleaned. */
function literalSecrets(spec: McpServerSpec): string[] {
  const values = [...Object.values(spec.headers || {}), ...Object.values(spec.env || {})].map(String);
  try {
    const u = new URL(spec.url as string);
    if (u.password) values.push(u.password);
    values.push(...[...u.searchParams.values()], ...u.pathname.split('/').filter((s) => s.length >= 20));
  } catch { /* a local server, or a URL that does not parse */ }
  return values.filter((v) => v.length >= 6 && !REF_ONLY.test(v));
}

export const scrub = (text: unknown, spec: McpServerSpec): string =>
  literalSecrets(spec).reduce((t, secret) => t.split(secret).join(HIDDEN), String(text));

/* ---------- checking and applying an edit ---------- */

export const isMap = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function plainMap(value: unknown, what: string, nameRule: RegExp): Record<string, string | null> | undefined {
  if (value === undefined) return undefined;
  if (!isMap(value)) throw new Error(`"${what}" must be an object of name: value`);
  const entries = Object.entries(value);
  if (entries.length > MAX_ENTRIES) throw new Error(`"${what}" can hold at most ${MAX_ENTRIES} entries`);
  for (const [k, v] of entries) {
    if (!nameRule.test(k)) throw new Error(`"${what}" has an invalid name`);
    if (v === null) continue;
    if (typeof v !== 'string' || v.length > MAX_VALUE || /[\r\n]/.test(v)) throw new Error(`"${what}.${k}" must be a single-line string, or null to remove it`);
  }
  return value as Record<string, string | null>;
}

/** Applies a name -> value | null patch to the current map; an empty result is dropped. */
function patched(current: Record<string, string> | undefined, patch: Record<string, string | null> | undefined) {
  if (patch === undefined) return current;
  const out: Record<string, string> = { ...(current || {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k]; else out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function checkUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) throw new Error('"url" must be a string');
  // Its scheme and host may come from the environment; the connect says so if they do not.
  if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(raw)) return raw;
  let u;
  try { u = new URL(raw); } catch { throw new Error('"url" is not a valid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('"url" must start with http:// or https://');
  return raw;
}

/** The new argument list. `{ keep: 2 }` stands for the third one there is now, which the form could only show masked. */
function checkArgs(value: unknown, current: string[]): string[] {
  const wrong = new Error(`"args" must be a list of at most ${MAX_ARGS} strings`);
  if (!Array.isArray(value) || value.length > MAX_ARGS) throw wrong;
  return value.map((a: unknown) => {
    const kept = isMap(a) && typeof a.keep === 'number' ? current[a.keep] : undefined;
    if (kept !== undefined) return kept;
    if (typeof a !== 'string' || a.length > MAX_VALUE) throw wrong;
    return a;
  });
}

export const LOCAL_ONLY = ['command', 'args', 'cwd', 'env'];
export const REMOTE_ONLY = ['url', 'transport', 'headers'];

function rejectOther(edit: Record<string, unknown>, fields: string[], kind: string) {
  const given = fields.filter((f) => edit[f] !== undefined);
  if (given.length) throw new Error(`${given.map((f) => `"${f}"`).join(', ')} cannot be used with a ${kind} server`);
}

/** Folds an edit's fields into a server entry, validating as it goes. `base` is the current entry for an update. */
export function buildSpec(edit: Record<string, unknown>, base: McpServerSpec | null): McpServerSpec {
  const local = base ? Boolean(base.command) : Boolean(edit.command);
  if (!base && Boolean(edit.command) === Boolean(edit.url)) {
    throw new Error('give either "command" (a local program) or "url" (a remote server), not both and not neither');
  }
  const spec: McpServerSpec = { ...(base || {}) };
  if (local) {
    rejectOther(edit, REMOTE_ONLY, 'local');
    if (edit.command !== undefined) {
      if (typeof edit.command !== 'string' || !edit.command.trim()) throw new Error('"command" must be a non-empty string');
      spec.command = edit.command.trim();
    }
    if (edit.args !== undefined) spec.args = checkArgs(edit.args, base?.args ?? []);
    if (edit.cwd !== undefined) {
      if (typeof edit.cwd !== 'string') throw new Error('"cwd" must be a string');
      if (edit.cwd.trim()) spec.cwd = edit.cwd.trim(); else delete spec.cwd;
    }
    const env = patched(spec.env, plainMap(edit.env, 'env', ENV_NAME));
    if (env) spec.env = env; else delete spec.env;
  } else {
    rejectOther(edit, LOCAL_ONLY, 'remote');
    if (edit.url !== undefined) spec.url = checkUrl(edit.url);
    if (edit.transport !== undefined) {
      if (edit.transport !== 'http' && edit.transport !== 'sse') throw new Error('"transport" must be "http" or "sse"');
      if (edit.transport === 'sse') spec.transport = 'sse'; else delete spec.transport;
    }
    const headers = patched(spec.headers, plainMap(edit.headers, 'headers', HEADER_NAME));
    if (headers) spec.headers = headers; else delete spec.headers;
  }
  return spec;
}

/**
 * The settings only the form offers (the model is not given them): each one's
 * new value, or null to take it out. Whether the result makes sense is the
 * hub's to say (McpHub.problems), as it is for a file written by hand.
 */
const ADVANCED = ['identity', 'serve', 'siteIcons', 'hiddenTools'] as const;
export function applyAdvanced(spec: McpServerSpec, edit: Record<string, unknown>): McpServerSpec {
  const out: McpServerSpec = { ...spec };
  for (const key of ADVANCED) {
    if (edit[key] === undefined) continue;
    if (edit[key] === null) delete out[key]; else (out as Record<string, unknown>)[key] = edit[key];
  }
  if (Array.isArray(out.hiddenTools) && !out.hiddenTools.length) delete out.hiddenTools;
  if (edit.disabled !== undefined) {
    if (typeof edit.disabled !== 'boolean') throw new Error('"disabled" must be true or false');
    if (edit.disabled) out.disabled = true; else delete out.disabled;
  }
  return out;
}

/** What is worth saying about an entry just written: a key left in the file, or sent in the clear. */
export function notes(spec: McpServerSpec, wrote: string[]): { hint?: string; warning?: string } {
  const out: { hint?: string; warning?: string } = {};
  const plain = Object.entries({ ...(spec.headers || {}), ...(spec.env || {}) })
    .filter(([k, v]) => wrote.includes(k) && SECRETISH.test(k) && !REF_ONLY.test(String(v)) && !String(v).includes('${'))
    .map(([k]) => k);
  if (plain.length) {
    out.hint = `${plain.join(', ')} is stored as plain text in mcp.json. To keep a key out of the file, set an environment`
      + ' variable for TinyWebUI and use "${NAME}" as the value instead.';
  }
  let url: URL | null = null;
  try { url = spec.url ? new URL(spec.url) : null; } catch { /* its address comes from the environment */ }
  if (url?.protocol === 'http:' && spec.headers && !/^(localhost$|127\.|\[::1\])/.test(url.hostname)) {
    out.warning = 'This URL is plain http to another machine, so its headers travel unencrypted. Prefer https.';
  }
  return out;
}
