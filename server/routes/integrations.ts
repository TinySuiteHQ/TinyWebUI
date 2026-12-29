/**
 * The MCP page's management API: every connected MCP server, and for those
 * that offer one (management.ts), its management views and actions.
 *
 * Who may see what is decided here, never by the server's manifest:
 *
 * - `instance` views (a server's own health, everyone's aggregate) are for
 *   admins in a multi-user deployment, and for the one person otherwise.
 * - `user` views show the caller's own data, so in a multi-user deployment
 *   they need the server to be bound to an identity (access/mcp_identity.ts):
 *   they are read on the caller's own connection, as the caller. On a server
 *   everyone shares, they are listed but unavailable -- including to admins,
 *   since there is no "own" data on a shared store.
 * - Actions run the server's own tools with the same connection as the view,
 *   and a destructive one needs an explicit confirmation in the request.
 * - Oversight (/api/admin/users/<id>/integrations): an admin reads another
 *   user's `user` views on that user's own connection, exactly as they see
 *   them. Read-only (there is no action route) and every read audited, like
 *   the oversight of chats in routes/admin.ts. A server everyone shares has no
 *   one user's data, so it is listed there without views. This is the only
 *   way to anyone else's data: the panel above is always the caller's own.
 * - An assistant's own memory (/api/assistants/<id>/memory): the caller's
 *   `user` views on the assistant's connection, with its actions. Only on a
 *   memory server that keeps the assistant apart, so it can never show or
 *   change the shared memory under the assistant's name.
 *
 * The browser never learns tool names or resource URIs; it names a server, a
 * view and an action by id, and gets back plain, bounded data.
 */

import { json, readJson, HttpError } from '../http.ts';
import { actor, type SignedIn } from '../access/auth_gate.ts';
import { audit } from '../audit.ts';
import { logger } from '../log.ts';
import { FEATURE } from '../../shared/features.ts';
import {
  parseManifest, publicView, viewUri, detailUri, actionArgs, shapeViewData, shapeDetail, ManifestError,
  type Manifest, type View
} from '../management.ts';
import { nameOf } from '../access/policy.ts';
import type { ManageAs, McpHub } from '../mcp.ts';
import { ownMemory } from '../assistant/memory.ts';
import type { ServerResponse } from 'node:http';
import type { Route, RouteContext, RouteDeps } from './types.ts';
import type { ActionReply, AssistantMemoryReply, AdminConnectorsReply, IntegrationServer, IntegrationsReply, OverseenServer } from '../../shared/api.ts';

const log = logger('integrations');

type As = ManageAs;

// Manifests are re-read at most this often per server and caller: they can
// differ by caller, and change when a server restarts with other settings.
const MANIFEST_TTL_MS = 30_000;

const SHARED_HINT = 'This server is shared by everyone here, so it keeps no data of your own to show. '
  + 'An admin can give it an identity to make it per-person.';
const OVERSIGHT_SHARED = 'Shared by everyone here, so it keeps no data of this user\'s own. '
  + 'Give it an identity to make it per-person.';

/** A short, safe error text from a server: first line, bounded. */
const serverMessage = (err: unknown) => String((err as Error)?.message || err).split('\n')[0].slice(0, 300);

export function integrationsRoutes({ config, hub, multiUser, store }: Pick<RouteDeps, 'config' | 'hub' | 'multiUser' | 'store'>): Route[] {
  const cache = new WeakMap<McpHub, Map<string, { at: number; manifest: Manifest }>>();

  const asFor = (auth: SignedIn, scope: 'shared' | 'user'): As =>
    (scope === 'shared' ? { shared: true } : { userId: typeof auth.userId === 'string' ? auth.userId : null });

  async function manifestAs(server: string, as: As): Promise<Manifest> {
    const h = hub();
    let byKey = cache.get(h);
    if (!byKey) cache.set(h, byKey = new Map());
    const key = `${server}\n${'shared' in as ? '*' : `${as.userId ?? ''}\n${as.persona ?? ''}`}`;
    const hit = byKey.get(key);
    if (hit && Date.now() - hit.at < MANIFEST_TTL_MS) return hit.manifest;
    const uri = h.manifests.get(server);
    if (!uri) throw new HttpError(404, 'this server has no management page');
    const manifest = parseManifest(await h.readResourceAs(server, uri, as), h.toolsOf(server));
    byKey.set(key, { at: Date.now(), manifest });
    return manifest;
  }

  /** Whether `auth` may open a view of this scope here, and if not, why. */
  function access(server: string, scope: View['scope'], auth: SignedIn): { as: As; reason?: undefined } | { as?: undefined; reason: string } {
    const shared = !hub().isBound(server);
    if (scope === 'instance') {
      if (multiUser() && !auth.isAdmin) return { reason: 'admins only' };
      return { as: asFor(auth, 'shared') };
    }
    if (shared) {
      if (multiUser()) return { reason: SHARED_HINT };
      return { as: asFor(auth, 'shared') };
    }
    return { as: asFor(auth, 'user') };
  }

  /**
   * Every view `auth` may know about on one server, each read from the
   * manifest of the connection it would be opened on.
   */
  async function viewsFor(server: string, auth: SignedIn) {
    const wantInstance = !multiUser() || auth.isAdmin;
    const bound = hub().isBound(server);
    const out: { view: View; as?: As; reason?: string }[] = [];
    let meta: Manifest | null = null;
    if (wantInstance || !bound) {
      const m = await manifestAs(server, { shared: true });
      meta = m;
      for (const view of m.views) {
        if (view.scope === 'instance' && !wantInstance) continue;
        if (view.scope === 'user' && bound) continue; // read from the user's own manifest below
        out.push({ view, ...access(server, view.scope, auth) });
      }
    }
    if (bound) {
      const m = await manifestAs(server, asFor(auth, 'user'));
      meta ??= m;
      for (const view of m.views) if (view.scope === 'user') out.push({ view, ...access(server, 'user', auth) });
    }
    return { meta: meta!, views: out };
  }

  /** One view, ready to read: or an HttpError saying why not. */
  async function openView(server: string, viewId: string, auth: SignedIn) {
    if (!hub().servers[server]) throw new HttpError(404, 'no such server');
    const { views } = await viewsFor(server, auth);
    const found = views.find((v) => v.view.id === viewId);
    if (!found) throw new HttpError(404, 'no such view');
    if (!found.as) throw new HttpError(403, found.reason!);
    return { view: found.view, as: found.as };
  }

  /** The user an admin is looking at, read as them: or an HttpError saying why not. */
  function overseen(id: string) {
    // As in routes/admin.ts: crossing users only means something when there are users.
    if (!multiUser()) throw new HttpError(403, 'admin_only');
    const user = store.users.get(id);
    if (!user) throw new HttpError(404, 'no such user');
    // A bound server is only ever told an approved user's identity
    // (mcp_identity.ts), so a pending or disabled account has no connection.
    if (user.status !== 'approved') throw new HttpError(409, 'this account is not approved, so it has no connection of its own to read');
    return { user, as: { userId: user.id } satisfies As };
  }

  /** One of `as`'s own views on a per-user server. */
  async function overseenView(server: string, viewId: string, as: As) {
    if (!hub().servers[server]) throw new HttpError(404, 'no such server');
    if (!hub().isBound(server)) throw new HttpError(403, OVERSIGHT_SHARED);
    const view = (await manifestAs(server, as)).views.find((v) => v.id === viewId && v.scope === 'user');
    if (!view) throw new HttpError(404, 'no such view');
    return view;
  }

  /** One of an assistant's own memory views, on its own connection. */
  async function memoryView(id: string, server: string, viewId: string, auth: SignedIn): Promise<{ view: View; as: As }> {
    if (!store.assistants.get(id, auth.userId)) throw new HttpError(404, 'no such assistant');
    const h = hub();
    if (!h.servers[server]) throw new HttpError(404, 'no such server');
    if (!h.isMemory(server) || !h.keepsApart(server)) throw new HttpError(403, 'this server does not keep an assistant\'s memory apart');
    const as: As = { userId: typeof auth.userId === 'string' ? auth.userId : null, persona: id };
    const view = (await manifestAs(server, as)).views.find((v) => v.id === viewId && v.scope === 'user');
    if (!view) throw new HttpError(404, 'no such view');
    return { view, as };
  }

  const sendView = async (res: ServerResponse, server: string, { view, as }: { view: View; as: As }, query: URLSearchParams) =>
    json(res, 200, shapeViewData(view, parseJson(await hub().readResourceAs(server, viewUri(view, query), as))));
  const sendItem = async (res: ServerResponse, server: string, { view, as }: { view: View; as: As }, id: string) =>
    json(res, 200, shapeDetail(view, parseJson(await hub().readResourceAs(server, detailUri(view, id), as))));

  async function act({ req, res, auth }: RouteContext<SignedIn>, server: string, { view, as }: { view: View; as: As }, actionId: string, assistant?: string) {
    const body = await readJson(req);
    const action = view.actions.find((a) => a.id === actionId);
    if (!action) throw new HttpError(404, 'no such action');
    // Destructive means the person said yes to this exact action, not
    // that the browser happened to send the request.
    if (action.destructive && body.confirm !== true) return json(res, 400, { error: 'confirm_required', confirm: action.confirm });
    const args = actionArgs(action, action.target === 'row' ? body.row : null, body.input);
    const result = await hub().callToolAs(server, action.tool, args, as);
    // Who did what to which server; never the arguments, which are data.
    audit('integration.action', { by: actor(auth), server, view: view.id, action: action.id, ok: !result.isError, ...(assistant ? { assistant } : {}) });
    cache.get(hub())?.clear();
    const message = result.text.slice(0, 2000);
    if (result.isError) return json(res, 422, { ok: false, message, error: serverMessage(message) || 'the server refused' });
    return json(res, 200, { ok: true, message } satisfies ActionReply);
  }

  // Oversight reads; it never acts, so the page is not even told the actions.
  const readOnly = (view: View) => ({ ...publicView(view), actions: [] });

  /** Runs a handler, turning manifest and server failures into clear statuses. */
  const guarded = (fn: (ctx: RouteContext<SignedIn>) => Promise<unknown>) =>
    async (ctx: RouteContext<SignedIn>) => {
      try { return await fn(ctx); } catch (err) {
        if (err instanceof HttpError) return json(ctx.res, err.status, { error: err.message });
        if (err instanceof ManifestError) return json(ctx.res, 400, { error: err.message });
        if (err instanceof SyntaxError) return json(ctx.res, 502, { error: 'the server answered with something that is not JSON' });
        return json(ctx.res, 502, { error: `the server could not answer: ${serverMessage(err)}` });
      }
    };

  const name = (raw: string) => decodeURIComponent(raw);
  const parseJson = (text: string) => JSON.parse(text.length > 2_000_000 ? '{}' : text);

  return [
    { method: 'GET', path: /^\/api\/integrations$/, feature: FEATURE.INTEGRATIONS, handle: async ({ res, auth }) => {
      const h = hub();
      const inventory = h.inventory([]).servers;
      const servers = await Promise.all(inventory.map(async (s) => {
        const bound = h.isBound(s.name);
        const row: IntegrationServer = {
          name: s.name,
          status: s.status,
          // Why a server failed can name hosts and commands: admins only.
          error: auth.isAdmin || !multiUser() ? s.error : null,
          perUser: bound,
          shared: multiUser() && !bound,
          tools: s.tools.length,
          bundled: s.bundled,
          managed: h.manifests.has(s.name) && s.status === 'ok',
          manifest: null
        };
        if (!row.managed) return row;
        try {
          const { meta, views } = await viewsFor(s.name, auth);
          row.manifest = {
            id: meta.id, title: meta.title, description: meta.description, icon: meta.icon, version: meta.version,
            views: views.map(({ view, as, reason }) => ({ ...publicView(view), available: Boolean(as), reason: reason ?? null }))
          };
        } catch (err) {
          log.warn(`${s.name}: management manifest unavailable (${serverMessage(err)})`);
          row.manageError = err instanceof ManifestError ? `invalid manifest: ${err.message}` : 'the server did not answer';
        }
        return row;
      }));
      return json(res, 200, { multiUser: multiUser(), servers } satisfies IntegrationsReply);
    } },

    { method: 'GET', path: /^\/api\/integrations\/([^/]+)\/views\/([^/]+)$/, feature: FEATURE.INTEGRATIONS,
      handle: guarded(async ({ res, url, auth, params: [server, viewId] }) =>
        sendView(res, name(server), await openView(name(server), name(viewId), auth), url.searchParams)) },

    { method: 'GET', path: /^\/api\/integrations\/([^/]+)\/views\/([^/]+)\/items\/([^/]+)$/, feature: FEATURE.INTEGRATIONS,
      handle: guarded(async ({ res, auth, params: [server, viewId, id] }) =>
        sendItem(res, name(server), await openView(name(server), name(viewId), auth), name(id))) },

    { method: 'POST', path: /^\/api\/integrations\/([^/]+)\/views\/([^/]+)\/actions\/([^/]+)$/, feature: FEATURE.INTEGRATIONS,
      handle: guarded(async (ctx) => {
        const [server, viewId, actionId] = ctx.params.map(name);
        return act(ctx, server, await openView(server, viewId, ctx.auth), actionId);
      }) },

    // What one assistant remembers apart, for the person asking. Read on the assistant's own page, so chat is enough.
    { method: 'GET', path: /^\/api\/assistants\/([\w.-]+)\/memory$/, feature: FEATURE.CHAT, handle: guarded(async ({ res, auth, params: [id] }) => {
      if (!store.assistants.get(id, auth.userId)) return json(res, 404, { error: 'no such assistant' });
      const servers = await ownMemory(hub(), typeof auth.userId === 'string' ? auth.userId : null, id);
      return json(res, 200, { servers: servers.map((s) => ({ ...s, views: s.views.map(publicView) })) } satisfies AssistantMemoryReply);
    }) },

    { method: 'GET', path: /^\/api\/assistants\/([\w.-]+)\/memory\/([^/]+)\/views\/([^/]+)$/, feature: FEATURE.CHAT,
      handle: guarded(async ({ res, url, auth, params: [id, server, viewId] }) =>
        sendView(res, name(server), await memoryView(id, name(server), name(viewId), auth), url.searchParams)) },

    { method: 'GET', path: /^\/api\/assistants\/([\w.-]+)\/memory\/([^/]+)\/views\/([^/]+)\/items\/([^/]+)$/, feature: FEATURE.CHAT,
      handle: guarded(async ({ res, auth, params: [id, server, viewId, item] }) =>
        sendItem(res, name(server), await memoryView(id, name(server), name(viewId), auth), name(item))) },

    { method: 'POST', path: /^\/api\/assistants\/([\w.-]+)\/memory\/([^/]+)\/views\/([^/]+)\/actions\/([^/]+)$/, feature: FEATURE.CHAT,
      handle: guarded(async (ctx) => {
        const [id, server, viewId, actionId] = ctx.params.map(name);
        return act(ctx, server, await memoryView(id, server, viewId, ctx.auth), actionId, id);
      }) },

    { method: 'GET', path: /^\/api\/admin\/users\/([\w-]+)\/integrations$/, feature: FEATURE.OVERSIGHT,
      handle: guarded(async ({ res, auth, params: [id] }) => {
        const { user, as } = overseen(id);
        audit('admin.view_user_integrations', { by: auth.userId, userId: user.id });
        const h = hub();
        const servers = await Promise.all(h.inventory([]).servers.map(async (s) => {
          const row: OverseenServer = { name: s.name, perUser: h.isBound(s.name), title: s.name, icon: null, views: [], reason: null };
          if (!row.perUser) return { ...row, reason: OVERSIGHT_SHARED };
          if (!h.manifests.has(s.name) || s.status !== 'ok') return { ...row, reason: s.status === 'ok' ? 'It offers no management page.' : 'It is not connected.' };
          try {
            const m = await manifestAs(s.name, as);
            const views = m.views.filter((v) => v.scope === 'user').map(readOnly);
            return { ...row, title: m.title || s.name, icon: m.icon ?? null, views, reason: views.length ? null : 'It shows no per-person views.' };
          } catch (err) {
            log.warn(`${s.name}: management manifest unavailable as an overseen user (${serverMessage(err)})`);
            return { ...row, reason: err instanceof ManifestError ? `invalid manifest: ${err.message}` : `the server did not answer: ${serverMessage(err)}` };
          }
        }));
        return json(res, 200, { user: { id: user.id, name: nameOf(config(), user), email: user.email }, servers } satisfies AdminConnectorsReply);
      }) },

    { method: 'GET', path: /^\/api\/admin\/users\/([\w-]+)\/integrations\/([^/]+)\/views\/([^/]+)$/, feature: FEATURE.OVERSIGHT,
      handle: guarded(async ({ res, url, auth, params: [id, server, viewId] }) => {
        const { user, as } = overseen(id);
        const view = await overseenView(name(server), name(viewId), as);
        audit('admin.view_user_integration', { by: auth.userId, userId: user.id, server: name(server), view: view.id });
        const text = await hub().readResourceAs(name(server), viewUri(view, url.searchParams), as);
        return json(res, 200, shapeViewData(view, parseJson(text)));
      }) },

    { method: 'GET', path: /^\/api\/admin\/users\/([\w-]+)\/integrations\/([^/]+)\/views\/([^/]+)\/items\/([^/]+)$/, feature: FEATURE.OVERSIGHT,
      handle: guarded(async ({ res, auth, params: [id, server, viewId, item] }) => {
        const { user, as } = overseen(id);
        const view = await overseenView(name(server), name(viewId), as);
        audit('admin.view_user_integration', { by: auth.userId, userId: user.id, server: name(server), view: view.id, item: name(item).slice(0, 200) });
        const text = await hub().readResourceAs(name(server), detailUri(view, name(item)), as);
        return json(res, 200, shapeDetail(view, parseJson(text)));
      }) }
  ];
}
