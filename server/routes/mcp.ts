import { json, readJson, UPLOAD_LIMIT } from '../http.ts';
import { LockedError } from '../config/config.ts';
import {
  HIDDEN, MAX_SERVERS, SERVER_NAME, applyAdvanced, buildSpec, isMap, maskArgs, notes, plainEnv, REF_ONLY, revisionOf, serversIn, urlForForm, withServers
} from '../config/mcp_edit.ts';
import { isBundled } from '../config/bundled.ts';
import { fingerprint } from '../access/policy.ts';
import { actor } from '../access/auth_gate.ts';
import { toolList } from './settings.ts';
import { audit } from '../audit.ts';
import { logger } from '../log.ts';
import type { ServerResponse } from 'node:http';
import type { Auth } from '../access/auth_gate.ts';
import type { McpServerSpec, McpServers } from '../config/config.ts';
import { FEATURE } from '../../shared/features.ts';
import type { Route, RouteDeps } from './types.ts';
import type { McpFileReply, McpSaveReply, McpServerSaved, McpServersReply, McpServerView, McpTestReply } from '../../shared/api.ts';

const log = logger('mcp');

/** A request that cannot be done as asked, with the status that says why. */
class Refused extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const KNOWN = new Set(['command', 'args', 'env', 'cwd', 'url', 'headers', 'transport', 'identity', 'serve', 'siteIcons', 'disabled', 'hiddenTools']);
const named = (map: unknown, show: (name: string, value: string) => boolean) =>
  Object.entries(isMap(map) ? map : {}).map(([name, v]) => ({ name, value: show(name, String(v)) ? String(v) : null }));

function view(name: string, spec: McpServerSpec): McpServerView {
  const { url, hidden } = spec.url ? urlForForm(String(spec.url)) : { url: '', hidden: false };
  const args = Array.isArray(spec.args) ? spec.args : [];
  return {
    name, type: spec.command ? 'local' : 'remote', disabled: Boolean(spec.disabled),
    command: spec.command ?? '', cwd: spec.cwd ?? '',
    args: maskArgs(args).map((text, i) => ({ text, hidden: text !== String(args[i]) && text.includes(HIDDEN) })),
    env: named(spec.env, plainEnv),
    url, urlHidden: hidden, transport: spec.transport === 'sse' ? 'sse' : 'http',
    headers: named(spec.headers, (_, v) => REF_ONLY.test(v)),
    identity: spec.identity ?? null, serve: (spec.serve as Record<string, unknown> | undefined) ?? null,
    siteIcons: typeof spec.siteIcons === 'boolean' ? spec.siteIcons : null,
    hiddenTools: Array.isArray(spec.hiddenTools) ? spec.hiddenTools.map(String) : [],
    bundled: isBundled(spec), otherFields: Object.keys(spec).filter((k) => !KNOWN.has(k))
  };
}

export function mcpRoutes({ applyServers, auditMcp, config, hub, source, testServer, toolsView }: Pick<RouteDeps, 'applyServers' | 'auditMcp' | 'config' | 'hub' | 'source' | 'testServer' | 'toolsView'>): Route[] {

  const listing = (): McpServersReply => {
    const text = source.readMcpFile();
    const reply = { path: source.mcpPath(), locked: source.mcpLocked, revision: revisionOf(text) };
    try {
      const servers = serversIn(text);
      return { ...reply, error: null, servers: Object.keys(servers).sort().filter((n) => isMap(servers[n])).map((n) => view(n, servers[n]!)) };
    } catch (err) { return { ...reply, error: err.message, servers: [] }; }
  };

  const unlocked = () => { if (source.mcpLocked) throw new LockedError('The MCP servers are set in code or frozen in this deployment: change them there.'); };
  /** A save made from an older copy of the file is refused rather than undoing what someone else did. */
  const checkRevision = (revision: unknown) => {
    if (typeof revision === 'string' && revision !== revisionOf(source.readMcpFile())) {
      throw new Refused(412, 'mcp.json has changed since you opened it. Load it again to see what is there now.');
    }
  };

  /**
   * The one way mcp.json is written from here: checked against the revision
   * the caller saw, validated, audited, and followed by the hub.
   */
  const save = async (text: string, auth: Auth, { revision, change, also }: { revision?: unknown; change?: { action: string; name: string }; also?: (servers: McpServers) => string[] } = {}) => {
    unlocked();
    checkRevision(revision);
    const before = fingerprint(config(), source.loadMcpServers());
    const again = also?.(source.loadMcpServers());
    let servers;
    try { servers = source.saveMcpFile(text); } catch (err) { throw err instanceof LockedError ? err : new Refused(400, err.message); }
    auditMcp(actor(auth), before, change);
    await applyServers(servers, again);
    log.info(`reloaded: ${hub().tools.length} tool(s)`);
  };

  /** Changes one entry and leaves the rest of the file as it is. */
  const edit = async (auth: Auth, action: string, name: string, revision: unknown, apply: (servers: McpServers) => void) => {
    unlocked();
    checkRevision(revision);
    const text = source.readMcpFile();
    let servers: McpServers;
    try { servers = serversIn(text); apply(servers); } catch (err) { throw err instanceof Refused ? err : new Refused(400, err.message); }
    await save(withServers(text, servers), auth, { change: { action, name } });
  };

  /** Fields folded into an entry, refused when the hub would not connect the result. */
  const folded = (name: string, fields: unknown, base: McpServerSpec | null): McpServerSpec => {
    if (!isMap(fields)) throw new Refused(400, '"server" must be an object of the fields to set');
    let spec: McpServerSpec;
    try { spec = applyAdvanced(buildSpec(fields, base), fields); } catch (err) { throw new Refused(400, err.message); }
    const problems = hub().problems(name, spec);
    if (problems.length) throw new Refused(400, problems.join('; '));
    return spec;
  };
  const existing = (servers: McpServers, name: string): McpServerSpec => {
    if (!Object.hasOwn(servers, name)) throw new Refused(404, `no such server "${name}"`);
    return servers[name]!;
  };
  const saved = (spec: McpServerSpec, fields: Record<string, unknown>): McpServerSaved => {
    const wrote = [fields.env, fields.headers].flatMap((m) => (isMap(m) ? Object.keys(m).filter((k) => m[k] !== null) : []));
    const { hint, warning } = notes(spec, wrote);
    return { ...listing(), notes: [hint, warning].filter((n): n is string => Boolean(n)) };
  };
  /** Runs a handler, answering a refusal with its own status and words. */
  const answering = async (res: ServerResponse, run: () => Promise<unknown>) => {
    try { return await run(); } catch (err) {
      if (err instanceof Refused) return json(res, err.status, { error: err.message });
      if (err instanceof LockedError) return json(res, 409, { error: err.message });
      throw err;
    }
  };

  return [
    // mcp.json can hold server credentials (env, headers): admins only.
    { method: 'GET', path: /^\/api\/mcp$/, feature: FEATURE.MCP, handle: ({ res }) => {
      const text = source.readMcpFile();
      return json(res, 200, { path: source.mcpPath(), text, locked: source.mcpLocked, revision: revisionOf(text) } satisfies McpFileReply);
    } },

    { method: 'POST', path: /^\/api\/mcp$/, feature: FEATURE.MCP, handle: ({ req, res, auth }) => answering(res, async () => {
      const { text, revision } = await readJson(req, UPLOAD_LIMIT);
      if (typeof text !== 'string') return json(res, 400, { error: 'text must be the contents of mcp.json' });
      // Saved as it was, the file is not what someone wants changed: it asks for every server to be connected afresh.
      const same = text.trim() === source.readMcpFile().trim();
      await save(text, auth, { revision, also: (servers) => (same ? Object.keys(servers) : []) });
      return json(res, 200, { tools: toolList(hub()), mcpErrors: hub().errors } satisfies McpSaveReply);
    }) },

    // The same file, entry by entry, for the page's form: credentials masked.
    { method: 'GET', path: /^\/api\/mcp\/servers$/, feature: FEATURE.MCP, handle: ({ res }) => json(res, 200, listing()) },

    { method: 'POST', path: /^\/api\/mcp\/servers$/, feature: FEATURE.MCP, handle: ({ req, res, auth }) => answering(res, async () => {
      const { name, server, revision } = await readJson(req);
      if (typeof name !== 'string' || !SERVER_NAME.test(name)) throw new Refused(400, 'A name is 1 to 32 letters, digits, "-" or "_", and starts with a letter or digit.');
      // It would read as the key that holds the servers.
      if (name === 'mcpServers') throw new Refused(400, 'Pick another name: mcp.json uses that one itself.');
      const spec = folded(name, server, null);
      await edit(auth, 'add', name, revision, (servers) => {
        if (Object.hasOwn(servers, name)) throw new Refused(409, `There is already a server named "${name}".`);
        if (Object.keys(servers).length >= MAX_SERVERS) throw new Refused(400, `At most ${MAX_SERVERS} servers can be configured.`);
        servers[name] = spec;
      });
      return json(res, 201, saved(spec, server as Record<string, unknown>));
    }) },

    // Connects what the form holds without saving it. `base` names the saved
    // server the fields are laid over, so a credential it only shows masked is
    // still the one that is tried. Refused where the file is locked: it runs a
    // command of the caller's choosing, just as saving one does.
    { method: 'POST', path: /^\/api\/mcp\/servers\/test$/, feature: FEATURE.MCP, handle: ({ req, res, auth }) => answering(res, async () => {
      unlocked();
      const { name, server, base } = await readJson(req);
      const label = typeof base === 'string' ? base : typeof name === 'string' && SERVER_NAME.test(name) ? name : 'test';
      let from: McpServerSpec | null = null;
      if (typeof base === 'string') {
        try { from = existing(serversIn(source.readMcpFile()), base); } catch (err) { throw err instanceof Refused ? err : new Refused(400, err.message); }
      }
      const spec = folded(label, server, from);
      audit('mcp.tested', { by: actor(auth), name: label, ...(spec.command ? { command: spec.command } : {}) });
      const gone = new AbortController();
      res.on('close', () => gone.abort());
      return json(res, 200, await testServer(label, spec, gone.signal) satisfies McpTestReply);
    }) },

    { method: 'PATCH', path: /^\/api\/mcp\/servers\/([^/]+)$/, feature: FEATURE.MCP, handle: ({ req, res, auth, params: [rawName] }) => answering(res, async () => {
      const name = decodeURIComponent(rawName!);
      const { server, revision } = await readJson(req);
      let spec: McpServerSpec | undefined;
      await edit(auth, 'update', name, revision, (servers) => { servers[name] = spec = folded(name, server, existing(servers, name)); });
      return json(res, 200, saved(spec!, server as Record<string, unknown>));
    }) },

    { method: 'DELETE', path: /^\/api\/mcp\/servers\/([^/]+)$/, feature: FEATURE.MCP, handle: ({ res, auth, url, params: [rawName] }) => answering(res, async () => {
      const name = decodeURIComponent(rawName!);
      await edit(auth, 'remove', name, url.searchParams.get('revision'), (servers) => { existing(servers, name); delete servers[name]; });
      return json(res, 200, listing());
    }) },

    // Disabling a server tears its connection down rather than filtering its
    // tools out client-side: an unwanted server is one fewer child process or
    // open connection, not just one the model happens not to be offered.
    { method: 'POST', path: /^\/api\/mcp\/servers\/([^/]+)\/toggle$/, feature: FEATURE.MCP, handle: ({ req, res, auth, params: [rawName] }) => answering(res, async () => {
      const name = decodeURIComponent(rawName!);
      const { disabled } = await readJson(req);
      await edit(auth, disabled ? 'disable' : 'enable', name, undefined, (servers) => {
        servers[name] = applyAdvanced(existing(servers, name), { disabled: Boolean(disabled) });
      });
      // The whole tools payload, as the other tool routes answer: the page puts it
      // in place of what it had, so a part left out (approvals) would go blank.
      return json(res, 200, toolsView());
    }) },

    // Tries a server that failed to connect again, now, rather than at its
    // next automatic attempt. It changes no configuration, so it is the tools
    // panel's to offer, and it works where mcp.json is set in code. One that is
    // connected is closed and opened again, which interrupts whoever is using
    // it: only for someone who runs the servers.
    { method: 'POST', path: /^\/api\/mcp\/servers\/([^/]+)\/retry$/, feature: FEATURE.TOOLS, handle: async ({ res, auth, params: [rawName] }) => {
      const name = decodeURIComponent(rawName!);
      if (!Object.hasOwn(hub().servers, name)) return json(res, 404, { error: `no such server "${name}"` });
      if (hub().clients.has(name) && auth.features.has(FEATURE.MCP)) await applyServers(hub().servers, [name]);
      else await hub().retry(name);
      return json(res, 200, toolsView());
    } }
  ];
}
