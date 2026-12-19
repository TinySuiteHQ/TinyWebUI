// OpenID Connect sign-in against a provider on loopback: the whole round trip,
// and every way an answer that does not check out is turned away.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OIDC_CALLBACK_PATH, OIDC_START_PATH, SIGNIN_PARAM } from '../shared/signin.ts';
import { checkClaims, verifyIdToken } from '../server/access/oidc.ts';
import { claimAt, identityOf, roleFromGroups } from '../server/access/oidc_config.ts';
import { oidcProblems } from '../server/access/oidc_config.ts';

const CLIENT = 'tinywebui-test';
const SECRET = 'client secret';
const b64url = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

/* ---------- a provider ---------- */

const keyPair = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
let signing = { kid: 'k1', ...keyPair() };
let published = [signing];
let jwksFetches = 0;
// What the next token request answers, set by each sign-in.
const codes = new Map();
const userinfo = new Map();

function jwt(claims, { kid = signing.kid, key = signing.privateKey, alg = 'RS256' } = {}) {
  const head = b64url({ alg, typ: 'JWT', kid });
  const body = b64url(claims);
  const sig = alg === 'none' ? '' : sign('sha256', Buffer.from(`${head}.${body}`), key).toString('base64url');
  return `${head}.${body}.${sig}`;
}

const provider = createServer(async (req, res) => {
  const url = new URL(req.url, issuer);
  const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (url.pathname === '/.well-known/openid-configuration') {
    return send(200, {
      issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
      userinfo_endpoint: `${issuer}/userinfo`, end_session_endpoint: `${issuer}/logout`
    });
  }
  if (url.pathname === '/jwks') {
    jwksFetches++;
    return send(200, { keys: published.map((k) => ({ ...k.publicKey.export({ format: 'jwk' }), kid: k.kid, use: 'sig', alg: 'RS256' })) });
  }
  if (url.pathname === '/token' && req.method === 'POST') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const form = new URLSearchParams(raw);
    if (req.headers.authorization !== `Basic ${Buffer.from(`${CLIENT}:${SECRET.replace(/ /g, '+')}`).toString('base64')}`) return send(401, { error: 'invalid_client' });
    const pending = codes.get(form.get('code'));
    codes.delete(form.get('code'));
    if (!pending) return send(400, { error: 'invalid_grant' });
    // PKCE: the verifier must be the one the challenge was made from.
    if (createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== pending.challenge) return send(400, { error: 'invalid_grant', error_description: 'pkce' });
    if (form.get('redirect_uri') !== redirectUri) return send(400, { error: 'invalid_grant', error_description: 'redirect_uri' });
    return send(200, { access_token: pending.accessToken, token_type: 'Bearer', id_token: pending.idToken });
  }
  if (url.pathname === '/userinfo') {
    const info = userinfo.get(String(req.headers.authorization).replace(/^Bearer /, ''));
    return info ? send(200, info) : send(401, { error: 'invalid_token' });
  }
  send(404, { error: 'not found' });
});
await new Promise((ok) => provider.listen(0, '127.0.0.1', ok));
const issuer = `http://127.0.0.1:${provider.address().port}`;

/* ---------- the app ---------- */

const dir = mkdtempSync(join(tmpdir(), 'tinywebui-oidc-'));
const { start } = await import('../server/server.ts');
// The redirect URI names the app; the port is only known once it listens, and nothing
// here sends the browser there itself, so a placeholder host is enough for the provider's check.
const redirectUri = `http://localhost:1${OIDC_CALLBACK_PATH}`;
const srv = await start({
  port: 0, host: '127.0.0.1', configFile: false, mcpServers: {},
  dbPath: join(dir, 'chats.db'),
  config: {
    authMode: 'oidc', sessionSecret: 's'.repeat(48),
    baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm', autoTitle: false,
    oidcIssuer: issuer, oidcClientId: CLIENT, oidcClientSecret: SECRET, oidcRedirectUri: redirectUri,
    oidcProviderName: 'Test IdP',
    oidcRoleGroups: { admin: ['wiki-admins'] },
    oidcAllowedGroups: ['staff', 'wiki-admins'],
    access: { newUsers: 'approved', bootstrapAdmins: ['sub-boot'] }
  }
});
const base = `http://127.0.0.1:${srv.address().port}`;
test.after(() => { srv.shutdown(); provider.close(); });

const cookieOf = (res, name) => res.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`));

/**
 * A browser's sign-in: start, the provider's answer (`answer` shapes it), the
 * callback. The reply is where the callback sends the browser, and its cookies.
 */
async function signIn(claims, answer = {}) {
  const started = await fetch(`${base}${OIDC_START_PATH}`, { redirect: 'manual' });
  assert.equal(started.status, 302);
  const at = new URL(started.headers.get('location'));
  assert.equal(at.origin + at.pathname, `${issuer}/authorize`);
  const q = at.searchParams;
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.equal(q.get('client_id'), CLIENT);
  assert.equal(q.get('redirect_uri'), redirectUri);
  const state = cookieOf(started, 'tinywebui_oidc');
  const now = Math.floor(Date.now() / 1000);
  const code = `code-${Math.random()}`;
  const accessToken = `at-${Math.random()}`;
  const idClaims = { iss: issuer, aud: CLIENT, iat: now, exp: now + 300, nonce: q.get('nonce'), ...claims };
  codes.set(code, { challenge: q.get('code_challenge'), accessToken, idToken: answer.idToken ? answer.idToken(idClaims) : jwt(idClaims) });
  if (answer.userinfo) userinfo.set(accessToken, answer.userinfo);
  const back = new URLSearchParams({ code, state: answer.state ?? q.get('state') });
  const cookie = answer.cookie === undefined ? state : answer.cookie;
  const done = await fetch(`${base}${OIDC_CALLBACK_PATH}?${back}`, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  return { status: done.status, location: done.headers.get('location'), session: cookieOf(done, 'tinywebui_session') };
}

const failure = (r) => new URL(r.location, base).searchParams.get(SIGNIN_PARAM);
const me = async (session) => (await fetch(`${base}/api/auth/me`, { headers: { cookie: session } })).json();

/* ---------- tests ---------- */

test('signed out: the page is told to offer the provider, and there is no password sign-in', async () => {
  const anon = await (await fetch(`${base}/api/auth/me`)).json();
  assert.equal(anon.authMode, 'oidc');
  assert.equal(anon.user, null);
  assert.equal(anon.oidcProvider, 'Test IdP');
  assert.equal((await fetch(`${base}/api/auth/login`, { method: 'POST', body: '{}' })).status, 404);
  assert.equal((await fetch(`${base}/api/chats`)).status, 401);
});

test('a sign-in that checks out ends in a session for the person the provider names', async () => {
  const r = await signIn({ sub: 'sub-amy', email: 'Amy@Example.com', name: 'Amy', groups: ['staff'] });
  assert.equal(r.status, 302);
  assert.equal(r.location, '/');
  assert.ok(r.session);
  const who = await me(r.session);
  assert.equal(who.user.email, 'amy@example.com');
  assert.equal(who.user.name, 'Amy');
  assert.equal(who.user.role, 'user');
  assert.equal(who.isAdmin, false);
  assert.equal((await fetch(`${base}/api/chats`, { headers: { cookie: r.session } })).status, 200);
  // The same subject again is the same account.
  const again = await signIn({ sub: 'sub-amy', email: 'amy@example.com', groups: ['staff'] });
  assert.equal((await me(again.session)).user.id, who.user.id);
});

test('groups decide the role at every sign-in, and a pin in the files outranks them', async () => {
  const admin = await signIn({ sub: 'sub-bo', groups: ['wiki-admins'] });
  assert.equal((await me(admin.session)).isAdmin, true);
  // Out of the admins' group: no longer an admin at the next sign-in.
  const later = await signIn({ sub: 'sub-bo', groups: ['staff'] });
  assert.equal((await me(later.session)).isAdmin, false);
  const boot = await signIn({ sub: 'sub-boot', groups: ['staff'] });
  assert.equal((await me(boot.session)).isAdmin, true);
});

test('groups the ID token leaves out are read from userinfo, for the same subject only', async () => {
  const r = await signIn({ sub: 'sub-cy' }, { userinfo: { sub: 'sub-cy', groups: ['staff'], email: 'cy@example.com' } });
  assert.equal(r.location, '/');
  assert.equal((await me(r.session)).user.email, 'cy@example.com');
  const other = await signIn({ sub: 'sub-di' }, { userinfo: { sub: 'someone-else', groups: ['staff'] } });
  assert.equal(failure(other), 'denied');
});

test('someone outside oidcAllowedGroups is turned away without a session', async () => {
  const r = await signIn({ sub: 'sub-ed', groups: ['contractors'] });
  assert.equal(failure(r), 'denied');
  assert.equal(r.session, undefined);
});

test('an unverified email is not taken', async () => {
  const r = await signIn({ sub: 'sub-fay', email: 'fay@example.com', email_verified: false, groups: ['staff'] });
  assert.equal((await me(r.session)).user.email, null);
});

test('an answer that is not this browser\'s sign-in is refused', async () => {
  const claims = { sub: 'sub-gus', groups: ['staff'] };
  assert.equal(failure(await signIn(claims, { state: 'forged' })), 'failed');
  assert.equal(failure(await signIn(claims, { cookie: null })), 'expired');
  assert.equal(failure(await signIn(claims, { cookie: 'tinywebui_oidc=e30.forged' })), 'expired');
  // An error from the provider comes back as one.
  const denied = await fetch(`${base}${OIDC_CALLBACK_PATH}?error=access_denied`, { redirect: 'manual' });
  assert.equal(new URL(denied.headers.get('location'), base).searchParams.get(SIGNIN_PARAM), 'denied');
});

test('an ID token that does not check out is refused', async () => {
  const claims = { sub: 'sub-hal', groups: ['staff'] };
  const stranger = keyPair();
  const cases = {
    'signed by another key': (c) => jwt(c, { key: stranger.privateKey }),
    'unsigned (alg none)': (c) => jwt(c, { alg: 'none' }),
    'changed after signing': (c) => { const [h, , s] = jwt(c).split('.'); return `${h}.${b64url({ ...c, sub: 'sub-admin' })}.${s}`; },
    'another nonce': (c) => jwt({ ...c, nonce: 'replayed' }),
    'another audience': (c) => jwt({ ...c, aud: 'another-client' }),
    'another issuer': (c) => jwt({ ...c, iss: 'https://evil.example' }),
    'expired': (c) => jwt({ ...c, exp: c.iat - 3600 })
  };
  for (const [what, idToken] of Object.entries(cases)) {
    const r = await signIn(claims, { idToken });
    assert.ok(['failed', 'expired'].includes(failure(r)), `${what}: ${r.location}`);
    assert.equal(r.session, undefined, what);
  }
});

test('a rotated signing key is fetched again', async () => {
  const before = jwksFetches;
  signing = { kid: 'k2', ...keyPair() };
  published = [...published, signing];
  const r = await signIn({ sub: 'sub-ivy', groups: ['staff'] });
  assert.equal(r.location, '/');
  assert.equal(jwksFetches, before + 1);
});

test('a disabled account does not get a session', async () => {
  const admin = await signIn({ sub: 'sub-jo', groups: ['wiki-admins'] });
  const kim = await signIn({ sub: 'sub-kim', groups: ['staff'] });
  const kimId = (await me(kim.session)).user.id;
  const set = await fetch(`${base}/api/admin/users/${kimId}`, {
    method: 'PATCH', headers: { cookie: admin.session, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'disabled' })
  });
  assert.equal(set.status, 200);
  const r = await signIn({ sub: 'sub-kim', groups: ['staff'] });
  assert.equal(failure(r), 'disabled');
  assert.equal(r.session, undefined);
});

test('signing out ends the session here and sends the browser to the provider\'s sign-out', async () => {
  const r = await signIn({ sub: 'sub-lee', groups: ['staff'] });
  const out = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { cookie: r.session } });
  const { redirect } = await out.json();
  const to = new URL(redirect);
  assert.equal(to.origin + to.pathname, `${issuer}/logout`);
  assert.equal(to.searchParams.get('client_id'), CLIENT);
  assert.equal(to.searchParams.get('post_logout_redirect_uri'), 'http://localhost:1/');
  assert.equal((await me(r.session)).user, null);
});

test('non-admins do not see the provider settings', async () => {
  const r = await signIn({ sub: 'sub-max', groups: ['staff'] });
  const cfg = await (await fetch(`${base}/api/config`, { headers: { cookie: r.session } })).json();
  for (const k of Object.keys(cfg)) assert.ok(!k.startsWith('oidc'), k);
});

/* ---------- the parts, alone ---------- */

test('the settings check names each problem', () => {
  const ok = {
    authMode: 'oidc', oidcIssuer: 'https://id.example', oidcClientId: 'c', oidcRedirectUri: `https://chat.example${OIDC_CALLBACK_PATH}`,
    oidcScopes: 'openid email', oidcIdClaim: 'sub', oidcEmailClaim: 'email', oidcNameClaim: 'name', oidcGroupsClaim: 'groups',
    oidcRoleGroups: {}, oidcAllowedGroups: []
  };
  const isRole = (r) => ['admin', 'user'].includes(r);
  assert.deepEqual(oidcProblems(ok, isRole), []);
  assert.deepEqual(oidcProblems({ ...ok, authMode: 'multiuser', oidcIssuer: '' }, isRole), []);
  const bad = (patch) => oidcProblems({ ...ok, ...patch }, isRole);
  assert.match(bad({ oidcIssuer: 'http://id.example' }).join(), /https/);
  assert.match(bad({ oidcRedirectUri: 'https://chat.example/callback' }).join(), /must end in/);
  assert.match(bad({ oidcScopes: 'email' }).join(), /openid/);
  assert.match(bad({ oidcRoleGroups: { owner: ['x'] } }).join(), /not a role/);
  assert.match(bad({ oidcRoleGroups: { admin: 'x' } }).join(), /list of group names/);
  assert.match(bad({ oidcClientId: '' }).join(), /oidcClientId/);
});

test('claims by dotted path, and roles from groups', () => {
  const claims = { sub: 1234, realm_access: { roles: ['a'] }, 'x.y': 'flat' };
  assert.deepEqual(claimAt(claims, 'realm_access.roles'), ['a']);
  assert.equal(claimAt(claims, 'x.y'), 'flat');
  assert.equal(claimAt(claims, 'realm_access.nope'), undefined);
  const names = { oidcIdClaim: 'sub', oidcEmailClaim: 'email', oidcNameClaim: 'name', oidcGroupsClaim: 'realm_access.roles' };
  assert.deepEqual(identityOf(claims, names), { externalId: '1234', email: null, name: null, groups: ['a'] });
  assert.equal(identityOf({}, names), null);
  assert.equal(roleFromGroups(['a'], {}, 'user'), null);
  assert.equal(roleFromGroups(['b'], { admin: ['a'] }, 'user'), 'user');
  assert.equal(roleFromGroups(['a', 'b'], { editor: ['b'], admin: ['a'] }, 'user'), 'editor');
});

test('ID tokens signed with EC and EdDSA keys verify; HMAC ones do not', () => {
  const claims = { sub: 'x' };
  const make = (alg, key, opts) => {
    const h = b64url({ alg }); const p = b64url(claims);
    return `${h}.${p}.${sign(opts?.hash ?? null, Buffer.from(`${h}.${p}`), { key, ...opts?.sig }).toString('base64url')}`;
  };
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  assert.deepEqual(verifyIdToken(make('ES256', ec.privateKey, { hash: 'sha256', sig: { dsaEncoding: 'ieee-p1363' } }), [{ key: ec.publicKey }]), claims);
  const ed = generateKeyPairSync('ed25519');
  assert.deepEqual(verifyIdToken(make('EdDSA', ed.privateKey), [{ key: ed.publicKey }]), claims);
  assert.throws(() => verifyIdToken(`${b64url({ alg: 'HS256' })}.${b64url(claims)}.x`, [{ key: ed.publicKey }]), /not accepted/);
  const now = Date.now();
  const s = Math.floor(now / 1000);
  assert.doesNotThrow(() => checkClaims({ iss: 'https://i/', aud: ['c', 'd'], azp: 'c', exp: s + 10, nonce: 'n' }, { issuer: 'https://i', clientId: 'c', nonce: 'n', now }));
  assert.throws(() => checkClaims({ iss: 'https://i', aud: ['c', 'd'], azp: 'd', exp: s + 10, nonce: 'n' }, { issuer: 'https://i', clientId: 'c', nonce: 'n', now }), /another party/);
});
