/**
 * Signing in against an OpenID Connect provider ('oidc' authMode): the
 * authorization code flow with PKCE, ending in an ordinary TinyWebUI session.
 *
 *   start     a state, a nonce and a PKCE verifier go into a short-lived,
 *             signed cookie; the browser goes to the provider.
 *   callback  the cookie must match the state that came back; the code is
 *             exchanged for tokens; the ID token's signature is checked
 *             against the provider's published keys, then its issuer,
 *             audience, expiry and nonce. Only then is the person who it names.
 *
 * The provider's discovery document and keys are fetched on first use and
 * kept for an hour; a key id not seen before fetches the keys again (a
 * rotation). That needs no throttle: an ID token comes from the token
 * endpoint, server to server, never from the browser. Nothing here trusts the request's Host:
 * where the provider sends the browser back is oidcRedirectUri.
 */
import { constants, createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify as verifySignature, type JsonWebKey, type KeyObject } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { logger } from '../log.ts';
import type { OidcSettings } from './oidc_config.ts';
import { OIDC_CALLBACK_PATH, type SigninFailure } from '../../shared/signin.ts';

const log = logger('oidc');

const STATE_COOKIE = 'tinywebui_oidc';
/** How long a sign-in may take at the provider before it has to start again. */
const STATE_TTL_MS = 10 * 60_000;
const DISCOVERY_TTL_MS = 60 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
/** Clock difference allowed between here and the provider. */
const SKEW_S = 120;
const MAX_BODY = 1024 * 1024;

/** Why a sign-in did not complete: what the sign-in page says, never the details (those are logged). */
export type OidcFailure = Exclude<SigninFailure, 'disabled'>;

export class OidcError extends Error {
  reason: OidcFailure;
  constructor(reason: OidcFailure, detail: string) { super(detail); this.reason = reason; }
}
const fail = (detail: string, reason: OidcFailure = 'failed'): never => { throw new OidcError(reason, detail); };

/** The parts of a provider's discovery document the flow uses. */
interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  end_session_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
}

const b64url = (buf: Buffer) => buf.toString('base64url');
const sha256 = (s: string) => createHash('sha256').update(s).digest();

/* ---------- the state cookie ---------- */

interface Pending { state: string; nonce: string; verifier: string; at: number }

function seal(p: Pending, secret: string): string {
  const body = b64url(Buffer.from(JSON.stringify(p)));
  return `${body}.${b64url(createHmac('sha256', secret).update(body).digest())}`;
}

function unseal(value: string | undefined, secret: string): Pending | null {
  const [body, mac] = String(value ?? '').split('.');
  if (!body || !mac) return null;
  const want = createHmac('sha256', secret).update(body).digest();
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return typeof p?.state === 'string' && typeof p.nonce === 'string' && typeof p.verifier === 'string' && typeof p.at === 'number' ? p : null;
  } catch { return null; }
}

function cookie(value: string, { secure, maxAge }: { secure: boolean; maxAge: number }): string {
  // Lax: the provider's redirect back is a top-level GET, which Lax sends with.
  return [`${STATE_COOKIE}=${value}`, `Path=${OIDC_CALLBACK_PATH}`, 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`, ...(secure ? ['Secure'] : [])].join('; ');
}

function readStateCookie(req: IncomingMessage): string | undefined {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === STATE_COOKIE) return part.slice(at + 1).trim();
  }
  return undefined;
}

const equal = (a: string, b: string) => {
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/* ---------- talking to the provider ---------- */

async function fetchJson(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  let res: Response;
  try { res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }); }
  catch (err) { return fail(`${new URL(url).host}: ${(err as Error).message}`, 'provider'); }
  const body = await res.text();
  if (body.length > MAX_BODY) fail(`${new URL(url).host} answered with more than ${MAX_BODY} bytes`, 'provider');
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { parsed = null; }
  if (!res.ok) {
    const why = (parsed as { error_description?: string; error?: string } | null);
    fail(`${new URL(url).host} answered HTTP ${res.status}${why?.error ? `: ${why.error}${why.error_description ? ` (${why.error_description})` : ''}` : ''}`, 'provider');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail(`${new URL(url).host} did not answer with a JSON object`, 'provider');
  return parsed as Record<string, unknown>;
}

const isHttpUrl = (v: unknown): v is string => {
  if (typeof v !== 'string') return false;
  try { return ['https:', 'http:'].includes(new URL(v).protocol); } catch { return false; }
};

/** The issuer as written in settings and as the provider writes it, compared without a trailing slash. */
const sameIssuer = (a: string, b: string) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');

/* ---------- ID token signatures ---------- */

// The asymmetric algorithms a provider signs ID tokens with. Never 'none', and
// never HMAC: a key here is the provider's public one, which must not double
// as a shared secret.
const ALGS: Record<string, { hash: string | null; pss?: boolean; ec?: boolean }> = {
  RS256: { hash: 'sha256' }, RS384: { hash: 'sha384' }, RS512: { hash: 'sha512' },
  PS256: { hash: 'sha256', pss: true }, PS384: { hash: 'sha384', pss: true }, PS512: { hash: 'sha512', pss: true },
  ES256: { hash: 'sha256', ec: true }, ES384: { hash: 'sha384', ec: true }, ES512: { hash: 'sha512', ec: true },
  EdDSA: { hash: null }
};

function decodePart(part: string | undefined, what: string): Record<string, unknown> {
  try {
    const v = JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8'));
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch { /* named below */ }
  return fail(`the ID token's ${what} is not JSON`);
}

/**
 * The claims of an ID token whose signature one of `keys` made, else an
 * OidcError. The checks of the claims themselves are the caller's.
 */
export function verifyIdToken(token: string, keys: { kid?: string; key: KeyObject }[]): Record<string, unknown> {
  const parts = token.split('.');
  if (parts.length !== 3) fail('the ID token is not a signed JWT');
  const [h, p, sig] = parts as [string, string, string];
  const header = decodePart(h, 'header');
  const alg = ALGS[String(header.alg)];
  if (!alg) fail(`the ID token is signed with ${String(header.alg)}, which is not accepted`);
  const kid = typeof header.kid === 'string' ? header.kid : undefined;
  const candidates = kid ? keys.filter((k) => k.kid === kid) : keys;
  const data = Buffer.from(`${h}.${p}`);
  const signature = Buffer.from(sig, 'base64url');
  const ok = candidates.some(({ key }) => {
    try {
      return verifySignature(alg!.hash, data, {
        key, ...(alg!.pss ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } : {}), ...(alg!.ec ? { dsaEncoding: 'ieee-p1363' as const } : {})
      }, signature);
    } catch { return false; }
  });
  if (!ok) fail(kid && !candidates.length ? `no key "${kid}" among the provider's keys` : 'the ID token signature does not verify');
  return decodePart(p, 'payload');
}

/** The claims an ID token must hold for this client and this sign-in. */
export function checkClaims(claims: Record<string, unknown>, { issuer, clientId, nonce, now = Date.now() }: { issuer: string; clientId: string; nonce: string; now?: number }): void {
  const s = Math.floor(now / 1000);
  if (typeof claims.iss !== 'string' || !sameIssuer(claims.iss, issuer)) fail(`the ID token's issuer is ${String(claims.iss)}, not ${issuer}`);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(clientId)) fail('the ID token is not for this client');
  if (aud.length > 1 && claims.azp !== undefined && claims.azp !== clientId) fail('the ID token was issued to another party');
  if (typeof claims.exp !== 'number' || claims.exp + SKEW_S < s) fail('the ID token has expired', 'expired');
  if (typeof claims.iat === 'number' && claims.iat - SKEW_S > s) fail('the ID token is issued in the future');
  if (typeof claims.nonce !== 'string' || !equal(claims.nonce, nonce)) fail('the ID token does not answer this sign-in (nonce)');
}

/* ---------- the flow ---------- */

export interface OidcResult { claims: Record<string, unknown> }

/** One provider's client: made once, reading the settings on each call so a reload counts. */
export function createOidc(settings: () => OidcSettings & { sessionSecret: string }) {
  let discovery: { issuer: string; at: number; doc: Discovery } | null = null;
  let jwks: { uri: string; at: number; keys: { kid?: string; key: KeyObject }[] } | null = null;

  async function discover(): Promise<Discovery> {
    const issuer = settings().oidcIssuer;
    if (discovery && discovery.issuer === issuer && Date.now() - discovery.at < DISCOVERY_TTL_MS) return discovery.doc;
    const doc = await fetchJson(`${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`);
    for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
      if (!isHttpUrl(doc[k])) fail(`the provider's discovery document has no ${k}`, 'provider');
    }
    // The document must be the issuer's own: a mismatch is a misconfiguration, or a mix-up.
    if (typeof doc.issuer !== 'string' || !sameIssuer(doc.issuer, issuer)) fail(`the discovery document names issuer ${String(doc.issuer)}, not ${issuer}`, 'provider');
    const out = doc as unknown as Discovery;
    if (out.end_session_endpoint !== undefined && !isHttpUrl(out.end_session_endpoint)) delete out.end_session_endpoint;
    if (out.userinfo_endpoint !== undefined && !isHttpUrl(out.userinfo_endpoint)) delete out.userinfo_endpoint;
    discovery = { issuer, at: Date.now(), doc: out };
    return out;
  }

  async function keys(uri: string, wantKid: string | undefined) {
    const fresh = jwks && jwks.uri === uri && Date.now() - jwks.at < DISCOVERY_TTL_MS;
    const known = !wantKid || jwks?.keys.some((k) => k.kid === wantKid);
    if (fresh && known) return jwks!.keys;
    const set = await fetchJson(uri);
    const list = Array.isArray(set.keys) ? set.keys : [];
    const parsed = list.flatMap((jwk: JsonWebKey & { kid?: unknown; use?: unknown }) => {
      if (jwk.use !== undefined && jwk.use !== 'sig') return [];
      try { return [{ ...(typeof jwk.kid === 'string' ? { kid: jwk.kid } : {}), key: createPublicKey({ key: jwk, format: 'jwk' }) }]; }
      catch { return []; }
    });
    if (!parsed.length) fail('the provider publishes no signing keys', 'provider');
    jwks = { uri, at: Date.now(), keys: parsed };
    return parsed;
  }

  /** Where the sign-in button sends the browser, and the cookie that remembers this sign-in. */
  async function start({ secure }: { secure: boolean }): Promise<{ location: string; setCookie: string }> {
    const s = settings();
    const doc = await discover();
    const pending: Pending = { state: b64url(randomBytes(32)), nonce: b64url(randomBytes(32)), verifier: b64url(randomBytes(48)), at: Date.now() };
    const url = new URL(doc.authorization_endpoint);
    const params: Record<string, string> = {
      response_type: 'code', client_id: s.oidcClientId, redirect_uri: s.oidcRedirectUri, scope: s.oidcScopes,
      state: pending.state, nonce: pending.nonce, code_challenge: b64url(sha256(pending.verifier)), code_challenge_method: 'S256'
    };
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return { location: url.toString(), setCookie: cookie(seal(pending, s.sessionSecret), { secure, maxAge: STATE_TTL_MS / 1000 }) };
  }

  /** The cookie gone, once a sign-in is over whatever its outcome. */
  const clearState = ({ secure }: { secure: boolean }) => cookie('', { secure, maxAge: 0 });

  /** The provider's answer, checked through to the claims of the person it names. */
  async function callback(req: IncomingMessage, query: URLSearchParams): Promise<OidcResult> {
    const s = settings();
    const error = query.get('error');
    if (error) fail(`the provider answered ${error}${query.get('error_description') ? `: ${query.get('error_description')}` : ''}`, error === 'access_denied' ? 'denied' : 'provider');
    const pending = unseal(readStateCookie(req), s.sessionSecret);
    if (!pending || Date.now() - pending.at > STATE_TTL_MS) fail('no sign-in of this browser is waiting (cookie missing or expired)', 'expired');
    const state = query.get('state') ?? '';
    if (!equal(state, pending!.state)) fail('the state that came back is not this sign-in\'s');
    const code = query.get('code');
    if (!code) fail('the provider sent no code');

    const doc = await discover();
    const form = new URLSearchParams({ grant_type: 'authorization_code', code: code!, redirect_uri: s.oidcRedirectUri, code_verifier: pending!.verifier });
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    const methods = doc.token_endpoint_auth_methods_supported;
    if (s.oidcClientSecret && (!methods || methods.includes('client_secret_basic'))) {
      // RFC 6749 2.3.1: each part form-encoded before it is joined.
      const enc = (v: string) => encodeURIComponent(v).replace(/%20/g, '+');
      headers.authorization = `Basic ${Buffer.from(`${enc(s.oidcClientId)}:${enc(s.oidcClientSecret)}`).toString('base64')}`;
    } else {
      form.set('client_id', s.oidcClientId);
      if (s.oidcClientSecret) form.set('client_secret', s.oidcClientSecret);
    }
    const tokens = await fetchJson(doc.token_endpoint, { method: 'POST', headers, body: form.toString() });
    if (typeof tokens.id_token !== 'string') fail('the provider sent no ID token');

    const kid = (() => { try { return JSON.parse(Buffer.from(String(tokens.id_token).split('.')[0]!, 'base64url').toString('utf8')).kid; } catch { return undefined; } })();
    const claims = verifyIdToken(tokens.id_token as string, await keys(doc.jwks_uri, typeof kid === 'string' ? kid : undefined));
    checkClaims(claims, { issuer: doc.issuer, clientId: s.oidcClientId, nonce: pending!.nonce });

    // What the ID token leaves out (groups, often) may be at the userinfo
    // endpoint. Only for the same subject; the ID token's own claims win.
    if (doc.userinfo_endpoint && typeof tokens.access_token === 'string') {
      try {
        const info = await fetchJson(doc.userinfo_endpoint, { headers: { authorization: `Bearer ${tokens.access_token}`, accept: 'application/json' } });
        if (info.sub === claims.sub) return { claims: { ...info, ...claims } };
        log.warn('userinfo named another subject than the ID token; left out');
      } catch (err) { log.warn(`userinfo: ${(err as Error).message}`); }
    }
    return { claims };
  }

  /** Where signing out sends the browser after the session here has ended: the provider's sign-out, or null. */
  async function logoutUrl(): Promise<string | null> {
    let doc: Discovery;
    try { doc = await discover(); } catch (err) { log.warn(`sign-out: ${(err as Error).message}`); return null; }
    if (!doc.end_session_endpoint) return null;
    const s = settings();
    const url = new URL(doc.end_session_endpoint);
    url.searchParams.set('client_id', s.oidcClientId);
    url.searchParams.set('post_logout_redirect_uri', new URL('/', s.oidcRedirectUri).toString());
    return url.toString();
  }

  return { start, callback, clearState, logoutUrl };
}

export type Oidc = ReturnType<typeof createOidc>;
