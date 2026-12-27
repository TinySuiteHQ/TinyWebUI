/**
 * manage_mcp -- lets the model add, change, remove and switch MCP servers in
 * mcp.json on the user's behalf.
 *
 * Two things make this tool different from the other built-ins:
 *
 * 1. A stdio server is a command run on this machine, so every call that
 *    changes something asks first (see `gated` in registerLocal and
 *    approvalFor), and an unattended run cannot use it at all.
 * 2. mcp.json holds credentials (headers, env, tokens in URLs). The model gets
 *    to write them but never to read them back: results carry the *names* of
 *    headers and env variables, never their values, and an update to either is
 *    a patch, so a key is never echoed back to change something next to it. A
 *    value written as `${NAME}` is filled in from TinyWebUI's environment at
 *    connect time (see expandRefs in config/refs.ts), which keeps the key out of the
 *    file and out of the chat altogether.
 *
 * The file is saved at once; the servers reconnect when the reply is finished
 * (server.js), so a turn never loses the tools it is in the middle of using.
 */

import type { McpServerSpec, McpServers } from '../config/config.ts';
import {
  HIDDEN, LOCAL_ONLY, MAX_SERVERS, REF_ONLY, REMOTE_ONLY, SERVER_NAME, buildSpec, maskArgs, maskUrl, notes, scrub
} from '../config/mcp_edit.ts';
import type { ToolArgs, ToolContext, ToolDef } from './types.ts';

export const MANAGE_MCP = 'manage_mcp';

/** A server's health, as the hub's inventory reports it. */
export interface ServerStatus { status: string; error: string | null; tools: number }

/** How this tool reads and writes mcp.json (app.mcpEdit in server.js). */
export interface McpEditor {
  /** Throws when mcp.json is not valid JSON. */
  servers(): McpServers;
  save(servers: McpServers, change: { by: string; change: { action: string; name: string } }): void;
  locked(): boolean;
  status(): Record<string, ServerStatus>;
  /** Why a local server's command cannot start, or null. */
  check?(spec: McpServerSpec): string | null;
}

export function mcpToolDef(): ToolDef {
  return {
    type: 'function',
    function: {
      name: MANAGE_MCP,
      description: [
        'Add, change, remove, enable or disable the MCP tool servers in mcp.json. The user is',
        'asked to approve every change, so say what you are about to do and why in your reply.',
        'Use "list" first to see what is configured and whether each server is connected.',
        '',
        'A server is either local ("command", optional "args", "env", "cwd": a program this',
        'machine runs) or remote ("url", optional "headers", "transport": "sse" for SSE servers,',
        'default Streamable HTTP). Never give both.',
        '',
        'Secrets. You can write API keys but never read them back: results show header and env',
        'NAMES only. To change one header, pass just that header; the others are kept. Pass null',
        'to remove one. Prefer "${NAME}" over a literal key, e.g. {"Authorization": "Bearer',
        '${GITHUB_TOKEN}"}: TinyWebUI fills it in from its own environment, so the key is never',
        'stored in mcp.json or in this chat. Use a literal value only if the user gave you the key',
        'in this conversation, and never repeat a key in your replies.',
        '',
        'Changes are saved immediately but take effect when your reply is finished: a new',
        "server's tools are available from the user's next message, so tell them that rather",
        'than trying to call them now. Only add servers the user asked for, and only commands',
        'they named or clearly approved: a local server runs as a program on their machine.',
        '',
        'Actions and what each needs:',
        '- list: nothing.',
        '- add: name, plus command or url (and optionally args, env, cwd, headers, transport).',
        '- update: name, plus only the fields to change. args replaces the whole list. env and',
        '  headers merge by name. You cannot switch a server between local and remote; remove and add.',
        '- remove: name. Permanent.',
        '- enable / disable: name. Disabling keeps the entry and drops the connection.'
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'add', 'update', 'remove', 'enable', 'disable'] },
          name: { type: 'string', description: 'Server name: letters, digits, "-" and "_", up to 32. It prefixes the names of its tools.' },
          command: { type: 'string', description: 'Local server: the program to run, e.g. "npx" or "uvx".' },
          args: { type: 'array', items: { type: 'string' }, description: 'Local server: its arguments.' },
          cwd: { type: 'string', description: 'Local server: working directory.' },
          env: { type: 'object', additionalProperties: { type: ['string', 'null'] }, description: 'Local server: environment variables to set. null removes one.' },
          url: { type: 'string', description: 'Remote server: its http(s) URL.' },
          transport: { type: 'string', enum: ['http', 'sse'], description: 'Remote server: "sse" only for SSE servers; the default is Streamable HTTP.' },
          headers: { type: 'object', additionalProperties: { type: ['string', 'null'] }, description: 'Remote server: request headers, e.g. an Authorization header. null removes one.' }
        },
        required: ['action']
      }
    }
  };
}

/* ---------- what the model is allowed to see ---------- */

const shown = (v: unknown) => (REF_ONLY.test(String(v)) ? String(v) : HIDDEN);
const maskMap = (obj: Record<string, unknown> | undefined) => obj && Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, shown(v)]));

function describe(name: string, spec: McpServerSpec, live?: ServerStatus) {
  const out: Record<string, unknown> = { name, type: spec.command ? 'local' : 'remote', enabled: !spec.disabled };
  if (spec.command) {
    out.command = spec.command;
    if (spec.args?.length) out.args = maskArgs(spec.args);
    if (spec.cwd) out.cwd = spec.cwd;
    if (spec.env && Object.keys(spec.env).length) out.env = maskMap(spec.env);
  } else {
    out.url = maskUrl(spec.url);
    out.transport = spec.transport === 'sse' ? 'sse' : 'http';
    if (spec.headers && Object.keys(spec.headers).length) out.headers = maskMap(spec.headers);
    // Names only: the value is each user's own, set per call, never stored here.
    if (spec.identity) out.identity = { header: spec.identity.header, claim: spec.identity.claim || 'id' };
  }
  if (live) {
    out.status = live.status;
    if (live.error) out.error = scrub(live.error, spec);
    out.tools = live.tools;
  }
  return out;
}

/**
 * `mcp`: { servers(), save(servers, change), locked(), status(), check(spec) }.
 * `servers()` throws when mcp.json is not valid JSON, so a broken file is
 * never overwritten with one new entry.
 */
export function callManageMcp(args: ToolArgs, { mcp, chatId }: { mcp?: McpEditor } & Partial<Pick<ToolContext, 'chatId'>> = {}): string {
  if (!mcp) return 'Error: this tool is not available here.';
  const { action } = args || {};
  const known = ['list', 'add', 'update', 'remove', 'enable', 'disable'];
  if (!known.includes(action)) return `Error: action must be one of ${known.join(', ')}.`;

  let servers;
  try { servers = mcp.servers(); } catch (err) { return `Error: ${err.message}`; }
  const live = mcp.status();

  if (action === 'list') {
    return JSON.stringify({
      editable: !mcp.locked(),
      servers: Object.keys(servers).sort().map((n) => describe(n, servers[n], live[n]))
    });
  }
  if (mcp.locked()) {
    return 'Error: the MCP servers are locked in this deployment (set in code, or frozen), so they cannot be changed from here. Tell the user to edit mcp.json themselves.';
  }

  const name = args.name;
  if (typeof name !== 'string' || !SERVER_NAME.test(name)) return 'Error: "name" must be 1-32 letters, digits, "-" or "_".';
  const exists = Object.hasOwn(servers, name);

  try {
    let wrote: string[] = [];
    if (action === 'add') {
      if (exists) return `Error: a server named "${name}" already exists. Use update to change it.`;
      if (Object.keys(servers).length >= MAX_SERVERS) return `Error: at most ${MAX_SERVERS} servers can be configured.`;
      servers[name] = buildSpec(args, null);
      wrote = [...Object.keys(args.headers || {}), ...Object.keys(args.env || {})];
    } else if (!exists) {
      return `Error: no server named "${name}". Use list to see what is configured.`;
    } else if (action === 'update') {
      const fields = [...LOCAL_ONLY, ...REMOTE_ONLY, 'args'].filter((f) => args[f] !== undefined);
      if (!fields.length) return 'Error: update needs at least one field to change.';
      servers[name] = buildSpec(args, servers[name]);
      wrote = [...Object.keys(args.headers || {}), ...Object.keys(args.env || {})];
    } else if (action === 'remove') {
      delete servers[name];
    } else {
      const on = action === 'enable';
      if (on) delete servers[name].disabled; else servers[name].disabled = true;
    }

    mcp.save(servers, { by: `assistant (chat ${chatId ?? '?'})`, change: { action, name } });

    const result: Record<string, unknown> = { saved: true, action, name, takes_effect: 'when this reply is finished; new tools are available from the next message' };
    if (action !== 'remove') {
      result.server = describe(name, servers[name]);
      Object.assign(result, notes(servers[name], wrote));
      const missing = servers[name].command && !servers[name].disabled ? mcp.check?.(servers[name]) : null;
      if (missing) result.warning = missing;
    }
    return JSON.stringify(result);
  } catch (err) {
    // Validation messages name fields, never values; save errors name the file.
    return `Error: ${err.message}`;
  }
}
