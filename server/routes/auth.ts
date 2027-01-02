import { ensureSetupCode, matchesSetupCode, removeSetupCode, setupCodeFrom } from '../access/setup_code.ts';
import { json, readJson, type Body } from '../http.ts';
import { isClosed, enabledEntries, findEntry, labelFor, thinkingView, takesImages, usesTools } from '../config/models.ts';
import type { ServerResponse } from 'node:http';
import { modelsFor, customizeFor, fingerprint, passwordProblem, resolveAccess, nameOf, declaredName, displayNameProblem, DEFAULT_ROLE, MIN_PASSWORD_LENGTH } from '../access/policy.ts';
import {
  hashPassword, hashToken, verifyPassword, clientAddress, legacyPasswordHash, createSession, destroySession, sessionToken, sessionCookie, clearCookie, isSecureRequest, provisionExternalUser
} from '../access/auth.ts';
import { createOidc, OidcError } from '../access/oidc.ts';
import { groupsAllowed, identityOf, roleFromGroups } from '../access/oidc_config.ts';
import { logger } from '../log.ts';
import { OIDC_CALLBACK_PATH, OIDC_START_PATH, SIGNIN_PARAM, type SigninFailure } from '../../shared/signin.ts';
import { audit } from '../audit.ts';
import { OWNER_ID } from '../access/auth_gate.ts';
import { normalizeEmail, validEmail } from '../access/email.ts';
import { FEATURE } from '../../shared/features.ts';
import { ownSessions } from '../../shared/settings.ts';
import type { Route, RouteDeps } from './types.ts';
import type { MeReply } from '../../shared/api.ts';

// Failed logins per client address: 5 misses locks that address out for 15 minutes.
const LOGIN_MAX = 5;
const LOGIN_WINDOW_MS = 15 * 60_000;
const DUMMY_PASSWORD_HASH = 'scrypt-v2$' + '0'.repeat(32) + '$' + '0'.repeat(64);
// Access requests: per address, and how many may wait at once, so an open
// sign-in page cannot be used to fill the admin's list.
const REQUEST_MAX = 5;
const REQUEST_WINDOW_MS = 60 * 60_000;
const MAX_WAITING = 50;
const NOTE_MAX = 500;

const log = logger('auth');

/** Sends the browser on; a sign-in's redirects are never cached. */
function redirect(res: ServerResponse, location: string, cookies: string[] = []): void {
  if (cookies.length) res.setHeader('set-cookie', cookies);
  res.writeHead(302, { location, 'cache-control': 'no-store' });
  res.end();
}
const signinFailed = (res: ServerResponse, reason: SigninFailure, cookies: string[] = []) =>
  redirect(res, `/?${SIGNIN_PARAM}=${reason}`, cookies);

const exactPath = (path: string) => new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$`);

function localAccount(body: Body): { error: string } | { error?: undefined; email: string; password: string } {
  const email = normalizeEmail(body.email);
  const password = typeof body.password === 'string' ? body.password : '';
  if (!validEmail(email)) return { error: 'enter a valid email address' };
  const problem = passwordProblem(password);
  if (problem) return { error: problem };
  return { email, password };
}

export function authRoutes({ config, modelFor, multiUser, source, store, version, runs }: Pick<RouteDeps, 'runs' | 'config' | 'modelFor' | 'multiUser' | 'source' | 'store' | 'version'>, setupCodeRequired = () => false): Route[] {
  const loginFailures = new Map<string, { first: number; count: number }>();
  let sweptAt = 0;
  function reserveLogin(keys: string[]) {
    const now = Date.now();
    if (now - sweptAt >= 60_000) {
      for (const [key, entry] of loginFailures) {
        if (now - entry.first >= LOGIN_WINDOW_MS) loginFailures.delete(key);
      }
      sweptAt = now;
    }
    const entries = keys.map((key) => {
      const current = loginFailures.get(key);
      return current && now - current.first < LOGIN_WINDOW_MS ? current : { first: now, count: 0 };
    });
    if (entries.some((entry) => entry.count >= LOGIN_MAX) || loginFailures.size >= 20_000) return null;
    keys.forEach((key, index) => {
      entries[index].count++;
      loginFailures.set(key, entries[index]);
    });
    return () => {
      keys.forEach((key, index) => {
        const entry = entries[index];
        if (loginFailures.get(key) === entry && --entry.count === 0) loginFailures.delete(key);
      });
    };
  }
  const requestCounts = new Map<string, { first: number; count: number }>();
  // Reads the settings at each call, so a reload of the client's settings counts.
  const oidc = createOidc(() => config());
  // Whether the sign-in page offers "Request access": an installation with an administrator, and not switched off.
  const requestsOpen = (cfg: ReturnType<typeof config>) =>
    cfg.authMode === 'multiuser' && store.users.localCount() > 0 && resolveAccess(cfg).allowRequests;

  return [
    { method: 'GET', path: /^\/api\/auth\/me$/, feature: null, handle: ({ res, auth, url }) => {
      const cfg = config();
      // Waiting or turned away: who they are, and nothing about the app.
      const signedIn = auth.userId !== undefined && (!auth.user || auth.user.status === 'approved');
      // `?chat=`: the model fields answer for that chat (the composer under an
      // open chat). Someone else's id, or none, gives the model new chats start on.
      const chatId = url.searchParams.get('chat');
      const chat = signedIn && chatId && auth.userId !== undefined ? store.chats.get(chatId, auth.userId) : null;
      const model = signedIn ? modelFor(auth.user?.id, auth.role, chat) : null;
      const needsSetup = cfg.authMode === 'multiuser' && store.users.localCount() === 0;
      const needsCode = needsSetup && setupCodeRequired();
      const allowed = signedIn ? modelsFor(cfg, auth.role) : [];
      // What the model picker would offer, counted the way /api/models lists it.
      const modelChoices = !signedIn ? 0
        : isClosed(cfg) ? enabledEntries(cfg).filter((e) => allowed === '*' || allowed.includes(e.id)).length
          : allowed === '*' ? null : allowed.length;
      return json(res, 200, {
        authMode: cfg.authMode,
        needsSetup,
        setupCodeRequired: needsCode,
        setupCodeFrom: needsCode ? setupCodeFrom() : null,
        // The sign-in page offers "Request access".
        canRequest: !auth.user && requestsOpen(cfg),
        logoutUrl: cfg.logoutUrl || '',
        // What the sign-in button names ("Sign in with ..."); empty unless authMode is 'oidc'.
        oidcProvider: cfg.authMode === 'oidc' ? cfg.oidcProviderName || 'single sign-on' : '',
        isAdmin: Boolean(auth.isAdmin),
        // What this person may personalise, and their saved instructions (multi-user only).
        customize: multiUser() && auth.user && signedIn ? customizeFor(cfg, auth.role) : [],
        instructions: multiUser() && auth.user && signedIn ? store.users.getPrefs(auth.user.id).instructions || '' : '',
        features: [...auth.features],
        models: allowed,
        modelChoices,
        model,
        modelLabel: signedIn ? labelFor(cfg, model!) : null,
        // What the admin left on for this model; both default to on.
        modelImages: signedIn ? takesImages(findEntry(cfg, (chat && runs.assistantOf(chat.id)?.model) || model)) : false,
        modelTools: signedIn ? usesTools(findEntry(cfg, model)) : false,
        // The levels this model lets a person pick, and its default; null when it leaves thinking to the provider.
        thinking: signedIn ? thinkingView(findEntry(cfg, model)?.thinking) : null,
        user: auth.user
          ? { id: auth.user.id, email: auth.user.email, name: nameOf(cfg, auth.user), role: auth.user.role, status: auth.user.status }
          : null,
        nameFromConfig: Boolean(auth.user) && declaredName(cfg, auth.user?.email) !== null,
        // Local accounts only: behind a gateway (SSO) passwords are the gateway's business.
        hasPassword: signedIn && cfg.authMode === 'multiuser' && Boolean(auth.user?.password_hash),
        // The one password rule, so every form can say it before the server has to.
        passwordMin: MIN_PASSWORD_LENGTH
      } satisfies MeReply);
    } },

    { method: 'POST', path: /^\/api\/auth\/login$/, feature: null, handle: async ({ req, res }) => {
      const cfg = config();
      if (cfg.authMode !== 'multiuser') return json(res, 404, { error: 'not found' });
      const { email, password: rawPassword } = await readJson(req);
      const password = typeof rawPassword === 'string' ? rawPassword : '';
      const normalized = normalizeEmail(email);
      const now = Date.now();
      const release = reserveLogin([`ip:${clientAddress(req, cfg.trustedProxyCidrs)}`, `email:${normalized.slice(0, 320)}`]);
      if (!release) return json(res, 429, { error: 'too many attempts, try again later' });
      const user = store.users.byEmail(normalized);
      const stored = user?.password_hash ?? DUMMY_PASSWORD_HASH;
      let verified: boolean;
      try { verified = await verifyPassword(password, stored); }
      catch (err) { release(); throw err; }
      if (!verified || !user?.password_hash) {
        audit('auth.rejected', { reason: 'bad_password' });
        return json(res, 401, { error: 'wrong email or password' });
      }
      // A pending account signs in to the waiting room, which opens the app once an admin approves it;
      // its session reaches nothing else (auth_gate.ts).
      release();
      if (legacyPasswordHash(stored)) {
        const upgraded = await hashPassword(password);
        if (!store.users.replacePassword(user.id, stored, upgraded)) return json(res, 409, { error: 'account changed, sign in again' });
      } else if (store.users.get(user.id)?.password_hash !== stored) {
        return json(res, 409, { error: 'account changed, sign in again' });
      }
      if (store.users.get(user.id)?.status === 'disabled') return json(res, 403, { error: 'account disabled' });
      store.users.sync(user.id, { last_login_at: now });
      const token = createSession(store, user.id, cfg.sessionTtlDays);
      audit('auth.login', { userId: user.id });
      res.setHeader('set-cookie', sessionCookie(token, cfg.sessionSecret, { secure: isSecureRequest(req, cfg.trustedProxyCidrs), ttlDays: cfg.sessionTtlDays }));
      return json(res, 200, { ok: true });
    } },

    { method: 'POST', path: /^\/api\/auth\/setup$/, feature: null, handle: async ({ req, res }) => {
      const cfg = config();
      if (cfg.authMode !== 'multiuser') return json(res, 404, { error: 'not found' });
      if (store.users.localCount() !== 0) return json(res, 409, { error: 'this installation already has an administrator' });
      const body = await readJson(req);
      const dbPath = source.dbPath(cfg);
      const allowedToClaim = () => {
        if (!setupCodeRequired()) return true;
        ensureSetupCode(dbPath);
        return matchesSetupCode(dbPath, body.setupCode);
      };
      if (store.users.localCount() !== 0) return json(res, 409, { error: 'this installation already has an administrator' });
      if (!allowedToClaim()) return json(res, 403, { error: 'a valid administrator setup code is required' });
      const account = localAccount(body);
      if (account.error !== undefined) return json(res, 400, { error: account.error });
      const passwordHash = await hashPassword(account.password);
      if (store.users.localCount() !== 0) return json(res, 409, { error: 'this installation already has an administrator' });
      if (!allowedToClaim()) return json(res, 403, { error: 'a valid administrator setup code is required' });
      if (store.users.byEmail(account.email)) return json(res, 409, { error: 'that email address is already in use' });
      const user = store.users.createFirstLocal({ ...account, passwordHash });
      if (!user) return json(res, 409, { error: 'this installation already has an administrator' });
      // Whether or not it was asked for: an earlier start may have left one.
      try { removeSetupCode(dbPath); }
      catch { log.warn('The administrator was created, but the setup code file could not be removed.'); }
      store.claimUnowned(user.id, { removeUserId: OWNER_ID });
      const token = createSession(store, user.id, cfg.sessionTtlDays);
      audit('user.provisioned', { userId: user.id, role: 'admin', status: 'approved', source: 'first-account' });
      audit('auth.login', { userId: user.id });
      res.setHeader('set-cookie', sessionCookie(token, cfg.sessionSecret, { secure: isSecureRequest(req, cfg.trustedProxyCidrs), ttlDays: cfg.sessionTtlDays }));
      return json(res, 201, { ok: true });
    } },

    // Asking for an account with an email, a password and an optional note: a pending local user an admin approves into a role.
    // The reply is the same whether or not the address already has an account,
    // so this cannot be used to find out who does; an existing account is never changed.
    { method: 'POST', path: /^\/api\/auth\/request-access$/, feature: null, handle: async ({ req, res }) => {
      const cfg = config();
      if (cfg.authMode !== 'multiuser') return json(res, 404, { error: 'not found' });
      if (!requestsOpen(cfg)) return json(res, 403, { error: 'access requests are turned off here; ask an administrator for an invitation' });
      const who = req.socket.remoteAddress || '?';
      const now = Date.now();
      const seen = requestCounts.get(who);
      const entry = seen && now - seen.first <= REQUEST_WINDOW_MS ? seen : { first: now, count: 0 };
      if (entry.count >= REQUEST_MAX) return json(res, 429, { error: 'too many requests, try again later' });
      const body = await readJson(req);
      const account = localAccount(body);
      if (account.error !== undefined) return json(res, 400, { error: account.error });
      if (body.note != null && typeof body.note !== 'string') return json(res, 400, { error: 'note must be text' });
      if (typeof body.note === 'string' && body.note.length > NOTE_MAX) return json(res, 400, { error: `keep the note under ${NOTE_MAX} characters` });
      const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : null;
      requestCounts.set(who, { first: entry.first, count: entry.count + 1 });
      // Hashed either way, so an address that already exists takes as long as one that does not.
      const outcome = store.users.requestAccess({ email: account.email, note, passwordHash: await hashPassword(account.password), maxWaiting: MAX_WAITING });
      if (outcome === 'full') return json(res, 503, { error: 'too many requests are waiting already; try again later' });
      if (outcome === 'created') audit('user.access_requested', { email: account.email });
      else audit('auth.rejected', { reason: 'request_for_existing_email' });
      return json(res, 202, { ok: true });
    } },

    { method: 'POST', path: /^\/api\/auth\/accept-invite$/, feature: null, handle: async ({ req, res }) => {
      const cfg = config();
      if (cfg.authMode !== 'multiuser') return json(res, 404, { error: 'not found' });
      const body = await readJson(req);
      const account = localAccount(body);
      if (account.error !== undefined) return json(res, 400, { error: account.error });
      const inviteToken = typeof body.token === 'string' ? body.token.trim() : '';
      if (!/^[0-9a-f]{64}$/i.test(inviteToken)) return json(res, 400, { error: 'invalid or expired invitation' });
      const passwordHash = await hashPassword(account.password);
      let result;
      try {
        result = store.users.acceptInvite({
          tokenHash: hashToken(inviteToken), email: account.email,
          passwordHash
        });
      } catch (err) {
        return json(res, 409, { error: 'that email address is already in use' });
      }
      if (result.error === 'email_mismatch') return json(res, 400, { error: 'this invitation is for a different email address' });
      if (result.error === 'email_taken') return json(res, 409, { error: 'that email address is already in use' });
      if (result.error) return json(res, 400, { error: 'invalid or expired invitation' });
      const token = createSession(store, result.user.id, cfg.sessionTtlDays);
      audit('user.provisioned', { userId: result.user.id, role: 'user', status: 'approved', source: 'invitation' });
      audit('auth.login', { userId: result.user.id });
      res.setHeader('set-cookie', sessionCookie(token, cfg.sessionSecret, { secure: isSecureRequest(req, cfg.trustedProxyCidrs), ttlDays: cfg.sessionTtlDays }));
      return json(res, 201, { ok: true });
    } },

    { method: 'POST', path: /^\/api\/auth\/logout$/, feature: null, handle: async ({ req, res }) => {
      const cfg = config();
      // The gateway owns the session; the client is sent to its logout page.
      if (cfg.authMode === 'trusted-header') return json(res, 200, { redirect: cfg.logoutUrl || null });
      if (!ownSessions(cfg.authMode)) return json(res, 404, { error: 'not found' });
      const token = sessionToken(req, cfg);
      if (token) destroySession(store, token);
      res.setHeader('set-cookie', clearCookie({ secure: isSecureRequest(req, cfg.trustedProxyCidrs) }));
      // Signed out here; with a provider, its own sign-out next (logoutUrl, if set, wins), so the next
      // sign-in asks again instead of passing straight through.
      if (cfg.authMode === 'oidc') return json(res, 200, { ok: true, redirect: cfg.logoutUrl || await oidc.logoutUrl() });
      return json(res, 200, { ok: true });
    } },

    // OpenID Connect: the sign-in button's link, which sends the browser to the provider.
    { method: 'GET', path: exactPath(OIDC_START_PATH), feature: null, handle: async ({ req, res }) => {
      const cfg = config();
      if (cfg.authMode !== 'oidc') return json(res, 404, { error: 'not found' });
      try {
        const { location, setCookie } = await oidc.start({ secure: isSecureRequest(req, cfg.trustedProxyCidrs) });
        return redirect(res, location, [setCookie]);
      } catch (err) {
        log.warn(`sign-in could not start: ${(err as Error).message}`);
        return signinFailed(res, err instanceof OidcError ? err.reason : 'provider');
      }
    } },

    // ...and where the provider sends it back: checked through to a person here and a session of their own.
    { method: 'GET', path: exactPath(OIDC_CALLBACK_PATH), feature: null, handle: async ({ req, res, url }) => {
      const cfg = config();
      if (cfg.authMode !== 'oidc') return json(res, 404, { error: 'not found' });
      const secure = isSecureRequest(req, cfg.trustedProxyCidrs);
      const done = [oidc.clearState({ secure })];
      let claims: Record<string, unknown>;
      try { ({ claims } = await oidc.callback(req, url.searchParams)); }
      catch (err) {
        const reason = err instanceof OidcError ? err.reason : 'provider';
        log.warn(`sign-in refused: ${(err as Error).message}`);
        audit('auth.rejected', { reason: `oidc_${reason}`, detail: (err as Error).message });
        return signinFailed(res, reason, done);
      }
      const who = identityOf(claims, cfg);
      if (!who) {
        log.warn(`sign-in refused: the ID token has no ${cfg.oidcIdClaim} claim`);
        audit('auth.rejected', { reason: 'oidc_missing_identity' });
        return signinFailed(res, 'failed', done);
      }
      if (!groupsAllowed(who.groups, cfg.oidcAllowedGroups)) {
        audit('auth.rejected', { reason: 'oidc_group', externalId: who.externalId });
        return signinFailed(res, 'denied', done);
      }
      const user = provisionExternalUser(store, cfg, {
        externalId: who.externalId, email: who.email, name: who.name,
        role: roleFromGroups(who.groups, cfg.oidcRoleGroups, DEFAULT_ROLE), by: 'oidc'
      });
      if (user.status === 'disabled') {
        audit('auth.rejected', { reason: 'disabled', userId: user.id });
        return signinFailed(res, 'disabled', done);
      }
      // A pending account signs in to the waiting room, as a local one does.
      const token = createSession(store, user.id, cfg.sessionTtlDays);
      audit('auth.login', { userId: user.id, via: 'oidc' });
      return redirect(res, '/', [...done, sessionCookie(token, cfg.sessionSecret, { secure, ttlDays: cfg.sessionTtlDays })]);
    } },

    // A local account's own display name: what the sidebar and people lists
    // call them. Sign-in still uses the email; gateway and OIDC names stay the
    // provider's, and one set in the files is changed there.
    { method: 'POST', path: /^\/api\/me\/name$/, feature: null, handle: async ({ req, res, auth }) => {
      const cfg = config();
      const user = auth.user;
      if (cfg.authMode !== 'multiuser' || !user?.password_hash) {
        return json(res, 404, { error: 'this account’s name comes from its sign-in provider' });
      }
      if (declaredName(cfg, user.email) !== null) return json(res, 409, { error: 'your display name is set in the config file (access.displayNames)' });
      const { name } = await readJson(req);
      const problem = displayNameProblem(name);
      if (problem) return json(res, 400, { error: problem });
      const updated = store.users.setName(user.id, String(name).trim());
      return json(res, 200, { name: updated?.name ?? null });
    } },

    // Changing your own password: the current one first, then the same rule as
    // everywhere. Wrong guesses count toward the login lockout, and every other
    // session of the account ends, so a stolen one stops working.
    { method: 'POST', path: /^\/api\/me\/password$/, feature: null, handle: async ({ req, res, auth }) => {
      const cfg = config();
      const user = auth.user;
      if (cfg.authMode !== 'multiuser' || !user?.password_hash) return json(res, 404, { error: 'this account has no password to change' });
      const { current, password } = await readJson(req);
      const release = reserveLogin([`email:${user.email}`, `ip:${clientAddress(req, cfg.trustedProxyCidrs)}`]);
      if (!release) return json(res, 429, { error: 'too many attempts, try again later' });
      let verified: boolean;
      try { verified = await verifyPassword(typeof current === 'string' ? current : '', user.password_hash); }
      catch (err) { release(); throw err; }
      if (!verified) {
        audit('auth.password_change_rejected', { userId: user.id });
        return json(res, 403, { error: 'your current password is not right' });
      }
      release();
      const problem = passwordProblem(password);
      if (problem || typeof password !== 'string') return json(res, 400, { error: problem || 'password must be text' });
      const passwordHash = await hashPassword(password);
      if (!store.users.replacePassword(user.id, user.password_hash, passwordHash)) {
        return json(res, 409, { error: 'account changed, sign in again' });
      }
      const token = sessionToken(req, cfg);
      if (token) store.users.deleteOtherSessions(user.id, hashToken(token));
      audit('auth.password_changed', { userId: user.id, by: user.id });
      return json(res, 200, { ok: true });
    } },

    // Tier 3's model pill: a personal choice among the role's models. In
    // tiers 1-2 the pill changes the configured model instead (/api/config).
    { method: 'POST', path: /^\/api\/me\/prefs$/, feature: null, handle: async ({ req, res, auth }) => {
      const cfg = config();
      if (!multiUser()) return json(res, 400, { error: 'preferences are per-user; set the model in settings' });
      // With accounts on, the auth gate answers 401 before this for anyone not signed in.
      const user = auth.user!;
      const { model, instructions } = await readJson(req);
      if (instructions !== undefined) {
        if (!customizeFor(cfg, auth.role).includes('instructions')) return json(res, 403, { error: 'your administrator has not enabled personal instructions' });
        if (instructions !== null && (typeof instructions !== 'string' || instructions.length > 4000)) return json(res, 400, { error: 'instructions must be text of at most 4000 characters, or null' });
        store.users.setPref(user.id, 'instructions', instructions && instructions.trim() ? instructions.trim() : null);
        if (model === undefined) return json(res, 200, { instructions: instructions && instructions.trim() ? instructions.trim() : '' });
      }
      if (!auth.features.has(FEATURE.MODEL_PICKER)) return json(res, 403, { error: 'feature not available to your role', feature: FEATURE.MODEL_PICKER });
      if (model !== null && (typeof model !== 'string' || !model.trim())) return json(res, 400, { error: 'model must be a model id or null' });
      const allowed = modelsFor(cfg, auth.role);
      if (model && isClosed(cfg) && !findEntry(cfg, model)) return json(res, 403, { error: 'that model is not available to you' });
      if (model && allowed !== '*' && !allowed.includes(model)) return json(res, 403, { error: 'that model is not available to you' });
      store.users.setPref(user.id, 'model', model ? model.trim() : null);
      return json(res, 200, { model: modelFor(user.id, auth.role) });
    } },

    // Non-secret facts about this deployment, for scripts verifying what is
    // running: build, config hash, database schema, auth, MCP server names.
    { method: 'GET', path: /^\/api\/meta$/, feature: null, handle: ({ res }) => json(res, 200, {
      version: version,
      schemaVersion: store.schemaVersion(),
      fingerprint: fingerprint(config(), source.loadMcpServers()),
      configMode: source.isFrozen() ? 'frozen' : 'editable',
      authMode: config().authMode,
      mcpServers: Object.keys(source.loadMcpServers()).sort()
    }) }
  ];
}
