import { randomBytes, createHmac, createHash, timingSafeEqual, scrypt } from 'node:crypto';
import { HttpError } from '../http.ts';
import { BlockList, isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { TLSSocket } from 'node:tls';
import { DEFAULT_ROLE, resolveAccess, isRole, type PolicyConfig, type UserPin } from './policy.ts';
import { audit } from '../audit.ts';
import type { Store } from '../store/index.ts';
import type { UserRole, UserRow, UserSync } from '../store/users.ts';
import type { Config } from '../config/config.ts';

/**
 * Session/cookie plumbing for local password login ('single' and 'multiuser'),
 * plus the identity resolution for 'trusted-header' further down.
 * No framework, no dependency: a signed HTTP-only cookie names a session
 * token, and the token itself is looked up (by its hash, never the raw
 * value) against the `sessions` table. When authMode is 'local' none of this
 * is ever called -- see auth_gate.js.
 */

const COOKIE_NAME = 'tinywebui_session';

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

/** Digests bearer-style secrets before persistence. */
export const hashToken = (value: unknown) => sha256(String(value));

/** HMAC-signs a value so a client can hold it without being able to forge it. */
function sign(value: string, secret: string) {
  return createHmac('sha256', secret).update(value).digest('hex');
}

function verify(value: string, sig: string, secret: string) {
  const expected = sign(value, secret);
  const a = Buffer.from(sig, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createSession(store: Store, userId: string, ttlDays = 30): string {
  const token = randomBytes(32).toString('hex');
  store.users.addSession(sha256(token), userId, Date.now() + ttlDays * 86400_000);
  return token;
}

export function destroySession(store: Store, token: string): void {
  store.users.deleteSession(sha256(token));
}

export function destroyUserSessions(store: Store, userId: string): void {
  store.users.deleteUserSessions(userId);
}

/** Builds the Set-Cookie header value for a freshly created session token. */
export function sessionCookie(token: string, secret: string, { secure = false, ttlDays = 30 } = {}): string {
  const signature = sign(token, secret);
  const parts = [
    `${COOKIE_NAME}=${token}.${signature}`,
    'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${Math.floor(ttlDays * 86400)}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearCookie({ secure = false } = {}): string {
  const parts = [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/* ---------- local passwords ---------- */

const LEGACY_SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SCRYPT = { ...LEGACY_SCRYPT, N: 32768, p: 3 };
let activeHashes = 0;
const waitingHashes: (() => void)[] = [];

async function derive(password: string, salt: Buffer, options: typeof SCRYPT): Promise<Buffer> {
  if (activeHashes >= 2) {
    if (waitingHashes.length >= 16) throw new HttpError(503, 'Password verification is busy. Try again shortly.');
    await new Promise<void>((resume) => waitingHashes.push(resume));
  } else activeHashes++;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, 32, options, (err, key) => err ? reject(err) : resolve(key));
    });
  } finally {
    const next = waitingHashes.shift();
    if (next) next();
    else activeHashes--;
  }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await derive(password, salt, SCRYPT);
  return `scrypt-v2$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export const legacyPasswordHash = (stored: string): boolean => stored.startsWith('scrypt$');

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const [kind, salt, hash, extra] = (stored ?? '').split('$');
  if ((kind !== 'scrypt' && kind !== 'scrypt-v2') || extra !== undefined ||
      !salt || !hash || !/^[0-9a-f]{32}$/.test(salt) || !/^[0-9a-f]{64}$/.test(hash)) return false;
  const actual = await derive(password, Buffer.from(salt, 'hex'), kind === 'scrypt' ? LEGACY_SCRYPT : SCRYPT);
  return timingSafeEqual(actual, Buffer.from(hash, 'hex'));
}

/** Only an authenticated proxy hop can supply a client address. */
export function clientAddress(req: IncomingMessage, trusted: string[]): string {
  const peer = req.socket.remoteAddress || '?';
  const forwarded = req.headers['x-forwarded-for'];
  const normalize = (ip: string) => ip.replace(/^::ffff:(?=\d+\.)/i, '');
  if (!ipInCidrs(peer, trusted) || typeof forwarded !== 'string') return normalize(peer);
  const hops = forwarded.split(',').map((ip) => normalize(ip.trim()));
  if (hops.length > 32 || hops.some((ip) => !isIP(ip))) return normalize(peer);
  return hops.reverse().find((ip) => !ipInCidrs(ip, trusted)) ?? normalize(peer);
}

/** The raw session token from a validly signed cookie, or null. */
export function sessionToken(req: IncomingMessage, cfg: Pick<Config, 'sessionSecret'>): string | null {
  const raw = readCookie(req);
  if (!raw) return null;
  const dot = raw.lastIndexOf('.');
  if (dot === -1) return null;
  const token = raw.slice(0, dot);
  return cfg.sessionSecret && verify(token, raw.slice(dot + 1), cfg.sessionSecret) ? token : null;
}

function readCookie(req: IncomingMessage) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (name === COOKIE_NAME) return part.slice(idx + 1).trim();
  }
  return null;
}

/** Whether the connection looks TLS-terminated, for the cookie's Secure flag. */
export function isSecureRequest(req: IncomingMessage, trustedProxyCidrs: string[] = []): boolean {
  if ((req.socket as TLSSocket | undefined)?.encrypted === true) return true;
  // X-Forwarded-Proto is a claim only a known proxy may make.
  return req.headers['x-forwarded-proto'] === 'https' && ipInCidrs(req.socket?.remoteAddress, trustedProxyCidrs);
}

/**
 * Resolves the logged-in user for a request, or null. Verifies the cookie's
 * signature first (cheap, rejects tampering/forgery), then looks up the
 * token's hash in `sessions` and checks expiry.
 */
export function getSessionUser(req: IncomingMessage, store: Store, cfg: Pick<Config, 'sessionSecret'>): UserRow | null {
  const token = sessionToken(req, cfg);
  if (!token) return null;

  const session = store.users.getSession(sha256(token));
  if (!session || session.expires_at < Date.now()) return null;

  return store.users.get(session.user_id);
}

/* ---------- trusted-header mode ---------- */

/** Parsed once per cidr list; `::ffff:1.2.3.4` peers are checked as IPv4. */
const blockLists = new WeakMap<string[], BlockList>();
export function ipInCidrs(ip: string | undefined, cidrs: unknown): boolean {
  if (!ip || !Array.isArray(cidrs) || !cidrs.length) return false;
  let list = blockLists.get(cidrs);
  if (!list) {
    list = new BlockList();
    for (const cidr of cidrs) {
      const [addr, bits] = String(cidr).split('/');
      const family = isIP(addr) === 6 ? 'ipv6' : 'ipv4';
      const prefix = bits === undefined ? (family === 'ipv6' ? 128 : 32) : Number(bits);
      list.addSubnet(addr, prefix, family);
    }
    blockLists.set(cidrs, list);
  }
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return list.check(mapped[1], 'ipv4');
  return list.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');
}

const LOGIN_TOUCH_MS = 60_000;

function header(req: IncomingMessage, name: string) {
  const v = req.headers[String(name).toLowerCase()];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === 'string' ? s.trim() : '';
}

/**
 * Resolves (and on first sight provisions) the user an upstream gateway has
 * vouched for. Returns { user } or { reject: reason }.
 *
 * Headers are believed only from a peer inside trustedProxyCidrs, judged by
 * the socket address -- never X-Forwarded-For, which the client controls.
 * The external id is the identity; email and name are metadata that follow
 * the gateway. Role follows the gateway when it sends one; status is only
 * ever set here on creation and otherwise belongs to TinyWebUI admins.
 */
export function resolveTrustedUser(req: IncomingMessage, store: Store, cfg: Config): { user: UserRow; reject?: undefined } | { reject: 'untrusted_peer' | 'missing_identity'; user?: undefined } {
  if (!ipInCidrs(req.socket?.remoteAddress, cfg.trustedProxyCidrs)) return { reject: 'untrusted_peer' };
  const externalId = header(req, cfg.trustedUserIdHeader).slice(0, 256);
  if (!externalId) return { reject: 'missing_identity' };
  const email = header(req, cfg.trustedEmailHeader).slice(0, 320).toLowerCase() || null;
  const name = header(req, cfg.trustedNameHeader).slice(0, 200) || null;
  const rawRole = header(req, cfg.trustedRoleHeader).toLowerCase();
  return { user: provisionExternalUser(store, cfg, { externalId, email, name, role: rawRole, by: 'gateway' }) };
}

/**
 * The person an outside identity names (a gateway's headers, an OIDC
 * provider's claims), made on first sight and brought up to date after.
 *
 * The external id is the identity; email and name are metadata that follow
 * the provider. Role follows the provider when it names one defined here;
 * status is only ever set here on creation and otherwise belongs to
 * TinyWebUI admins.
 */
export function provisionExternalUser(store: Store, cfg: PolicyConfig, { externalId, email, name, role: rawRole, by }:
  { externalId: string; email: string | null; name: string | null; role: string | null; by: 'gateway' | 'oidc' }): UserRow {
  // The provider may name any role defined here, custom ones included; anything else is ignored.
  const role: UserRole | null = rawRole && isRole(cfg, rawRole) ? rawRole : null;

  const now = Date.now();
  // Precedence: the files (bootstrapAdmins, access.users) > the provider's
  // role > defaults. What an admin decided is in access.users, so the file
  // outranks a provider that still says otherwise.
  const policy = resolveAccess(cfg);
  const pinned: UserPin = policy.bootstrapAdmins.includes(externalId)
    ? { role: 'admin', status: 'approved' }
    : policy.users[externalId] || {};
  const wantRole = pinned.role || role;
  const status = pinned.status || policy.newUsers;
  // provision() reads back the row it just made sure exists.
  const provisioned = store.users.provision({ externalId, role: wantRole || DEFAULT_ROLE, status, now });
  let user = provisioned.user!;
  const { created } = provisioned;
  if (created) audit('user.provisioned', { userId: user.id, role: user.role, status: user.status });

  const changes: UserSync = {};
  if (email !== user.email) {
    // Emails are unique; one held by another account is dropped, never merged.
    const next = email && store.users.emailTaken(email, user.id) ? null : email;
    if (next !== user.email) changes.email = next;
  }
  if (name !== user.name) changes.name = name;
  if (wantRole && wantRole !== user.role) {
    changes.role = wantRole;
    audit('user.role_changed', { userId: user.id, from: user.role, to: wantRole, by: pinned.role ? 'policy' : by });
  }
  if (pinned.status && pinned.status !== user.status) {
    changes.status = pinned.status;
    audit('user.status_changed', { userId: user.id, from: user.status, to: pinned.status, by: 'policy' });
  }
  if (!user.last_login_at || now - user.last_login_at > LOGIN_TOUCH_MS) changes.last_login_at = now;
  if (Object.keys(changes).length) user = store.users.sync(user.id, changes)!;
  return user;
}

/**
 * Brings every provisioned user in line with the files' access.users and
 * bootstrapAdmins, so a status decided in a file (a ban, say) holds even for
 * someone who has not made a request since -- their automations included.
 */
export function applyAccessPolicy(store: Store, cfg: PolicyConfig): void {
  const policy = resolveAccess(cfg);
  const pins: Record<string, UserPin> = { ...policy.users };
  for (const id of policy.bootstrapAdmins) pins[id] = { role: 'admin', status: 'approved' };
  for (const [externalId, pin] of Object.entries(pins)) {
    const user = store.users.byExternalId(externalId);
    if (!user) continue;
    const role = pin.role && pin.role !== user.role ? pin.role : null;
    const status = pin.status && pin.status !== user.status ? pin.status : null;
    if (!role && !status) continue;
    store.users.update(user.id, { ...(role ? { role } : {}), ...(status ? { status } : {}) });
    audit('user.policy_applied', { userId: user.id, ...(role ? { role } : {}), ...(status ? { status } : {}) });
  }
}
