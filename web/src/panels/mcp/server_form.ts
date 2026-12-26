/**
 * The add/edit server dialog's fields, and what they say as an edit to
 * mcp.json. The server never sends a credential back, only that there is one:
 * such a field is `kept`, shown as a mask, and stays as it is until something
 * is typed over it. An edit holds only what changed, so anything the form does
 * not show is not touched.
 */
import type { McpNamedValue, McpServerEdit, McpServerView } from '../../../../shared/api.ts';

/** `kept`: there is a stored value that is not shown; an empty `value` leaves it. */
export interface ValueRow { id: number, name: string, value: string, kept: boolean }
/** `keep`: the place of the stored argument this row masks, `mask` what is shown for it.
 * `blank`: the stored argument is an empty string, which some programs are given on purpose. */
export interface ArgRow { id: number, text: string, keep: number | null, mask: string, blank: boolean }

export interface ServerForm {
  name: string
  type: 'local' | 'remote'
  command: string
  args: ArgRow[]
  env: ValueRow[]
  cwd: string
  url: string
  /** What is shown for a stored URL that holds a credential, else empty. */
  urlMask: string
  transport: 'http' | 'sse'
  headers: ValueRow[]
  identityHeader: string
  identityClaim: string
  serve: string
  siteIcons: 'default' | 'on' | 'off'
  hiddenTools: string[]
}

let rows = 0;
export const newValue = (name = '', value = '', kept = false): ValueRow => ({ id: ++rows, name, value, kept });
export const newArg = (text = '', keep: number | null = null, mask = '', blank = false): ArgRow => ({ id: ++rows, text, keep, mask, blank });

export function formOf(s: McpServerView | null): ServerForm {
  const values = (list: McpNamedValue[] = []) => list.map((v) => newValue(v.name, v.value ?? '', v.value === null));
  return {
    name: s?.name ?? '', type: s?.type ?? 'local',
    command: s?.command ?? '', cwd: s?.cwd ?? '', env: values(s?.env),
    args: (s?.args ?? []).map((a, i) => (a.hidden ? newArg('', i, a.text) : newArg(a.text, null, '', !a.text))),
    url: s && !s.urlHidden ? s.url : '', urlMask: s?.urlHidden ? s.url : '', transport: s?.transport ?? 'http', headers: values(s?.headers),
    identityHeader: s?.identity?.header ?? '', identityClaim: s?.identity?.claim ?? 'id',
    serve: s?.serve ? JSON.stringify(s.serve, null, 2) : '',
    siteIcons: s?.siteIcons == null ? 'default' : s.siteIcons ? 'on' : 'off',
    hiddenTools: [...(s?.hiddenTools ?? [])]
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The named values as a patch: null takes a name out, one left alone is not mentioned. */
function valuesPatch(list: ValueRow[], before: McpNamedValue[], what: string): Record<string, string | null> | undefined {
  const out: Record<string, string | null> = {};
  const seen = new Set<string>();
  for (const row of list) {
    // A stored name is that name, odd spaces included.
    const name = before.some((v) => v.name === row.name) ? row.name : row.name.trim();
    if (!name) {
      if (row.value) throw new Error(`Give every ${what} a name.`);
      continue;
    }
    if (seen.has(name)) throw new Error(`There are two ${what}s named ${name}.`);
    seen.add(name);
    if (row.kept && !row.value) continue;
    if (before.find((v) => v.name === name)?.value !== row.value) out[name] = row.value;
  }
  for (const v of before) if (!seen.has(v.name)) out[v.name] = null;
  return Object.keys(out).length ? out : undefined;
}

/** What to send for this form, against the server as it was read (null: a new one). Throws in the reader's words. */
export function editOf(f: ServerForm, before: McpServerView | null): McpServerEdit {
  const was = formOf(before);
  const out: McpServerEdit = {};
  if (f.type === 'local') {
    if (!f.command.trim()) throw new Error('Give the command to run.');
    if (f.command.trim() !== was.command.trim()) out.command = f.command.trim();
    // An empty row is one nobody filled in, unless it stands for an argument that is empty.
    const args = f.args.filter((a) => a.text || a.keep !== null || a.blank).map((a) => (a.keep !== null && !a.text ? { keep: a.keep } : a.text));
    if (!same(args, was.args.map((a) => (a.keep !== null ? { keep: a.keep } : a.text)))) out.args = args;
    if (f.cwd.trim() !== was.cwd.trim()) out.cwd = f.cwd.trim();
    const env = valuesPatch(f.env, before?.env ?? [], 'variable');
    if (env) out.env = env;
    if (f.serve.trim() !== was.serve) {
      let serve: unknown = null;
      try { serve = f.serve.trim() ? JSON.parse(f.serve) : null; } catch { throw new Error('“Serve over HTTP” is not valid JSON.'); }
      out.serve = serve as McpServerEdit['serve'];
    }
  } else {
    if (!f.url.trim() && !f.urlMask) throw new Error('Give the server’s URL.');
    if (f.url.trim() && f.url.trim() !== was.url.trim()) out.url = f.url.trim();
    if (f.transport !== was.transport) out.transport = f.transport;
    const headers = valuesPatch(f.headers, before?.headers ?? [], 'header');
    if (headers) out.headers = headers;
  }
  const header = f.identityHeader.trim();
  if (header !== was.identityHeader || (header && f.identityClaim !== was.identityClaim)) out.identity = header ? { header, claim: f.identityClaim } : null;
  if (f.siteIcons !== was.siteIcons) out.siteIcons = f.siteIcons === 'default' ? null : f.siteIcons === 'on';
  if (!same(f.hiddenTools, was.hiddenTools)) out.hiddenTools = f.hiddenTools;
  return out;
}

/** Whether what is typed for this name should be hidden on screen; a reference to the environment never is. */
export const looksSecret = (name: string, value: string) => /key|token|secret|pass|auth|bearer|credential|cookie/i.test(name) && !value.includes('${');
