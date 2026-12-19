/**
 * OpenID Connect sign-in ('oidc' authMode): what the settings must say, and
 * how a provider's claims become a person here (an external id, an email, a
 * name, a role). Pure: no network, no store, so the config check can use it
 * without pulling in the sign-in flow (access/oidc.ts).
 */

import { OIDC_CALLBACK_PATH } from '../../shared/signin.ts';

/** The settings the flow reads. */
export interface OidcSettings {
  oidcIssuer: string;
  oidcClientId: string;
  oidcClientSecret: string;
  oidcRedirectUri: string;
  oidcScopes: string;
  oidcProviderName: string;
  oidcIdClaim: string;
  oidcEmailClaim: string;
  oidcNameClaim: string;
  oidcGroupsClaim: string;
  oidcRoleGroups: Record<string, string[]>;
  oidcAllowedGroups: string[];
}

const isLoopback = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]';

/** An http(s) URL, https unless it is this machine (a provider under test). */
function urlProblem(value: unknown, key: string): string | null {
  if (typeof value !== 'string' || !value) return `${key} is required with authMode 'oidc'`;
  let url: URL;
  try { url = new URL(value); } catch { return `${key} must be a URL`; }
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && isLoopback(url.hostname)) return null;
  return `${key} must be https (http only for localhost)`;
}

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0);

/** Every problem with the 'oidc' settings; none unless authMode is 'oidc'. `isRole` names the roles there are. */
export function oidcProblems(cfg: Record<string, any>, isRole: (name: string) => boolean): string[] {
  if (cfg.authMode !== 'oidc') return [];
  const out: string[] = [];
  for (const [key, value] of [['oidcIssuer', cfg.oidcIssuer], ['oidcRedirectUri', cfg.oidcRedirectUri]] as const) {
    const problem = urlProblem(value, key);
    if (problem) out.push(problem);
  }
  if (!out.some((p) => p.startsWith('oidcRedirectUri')) && new URL(cfg.oidcRedirectUri).pathname !== OIDC_CALLBACK_PATH) {
    out.push(`oidcRedirectUri must end in ${OIDC_CALLBACK_PATH}, as registered with the provider`);
  }
  if (typeof cfg.oidcClientId !== 'string' || !cfg.oidcClientId.trim()) out.push("oidcClientId is required with authMode 'oidc'");
  if (typeof cfg.oidcScopes !== 'string' || !cfg.oidcScopes.split(/\s+/).includes('openid')) out.push('oidcScopes must include openid');
  for (const key of ['oidcIdClaim', 'oidcEmailClaim', 'oidcNameClaim', 'oidcGroupsClaim']) {
    if (typeof cfg[key] !== 'string' || !cfg[key].trim()) out.push(`${key} must name a claim`);
  }
  const roles = cfg.oidcRoleGroups;
  if (!roles || typeof roles !== 'object' || Array.isArray(roles)) out.push('oidcRoleGroups must map a role to a list of groups, like { "admin": ["tinywebui-admins"] }');
  else {
    for (const [role, groups] of Object.entries(roles)) {
      if (!isRole(role)) out.push(`oidcRoleGroups: "${role}" is not a role`);
      else if (!isStringList(groups)) out.push(`oidcRoleGroups.${role} must be a list of group names`);
    }
  }
  if (!isStringList(cfg.oidcAllowedGroups)) out.push('oidcAllowedGroups must be a list of group names');
  return out;
}

/** A claim by name or dotted path (realm_access.roles); undefined when it is not there. */
export function claimAt(claims: Record<string, unknown>, path: string): unknown {
  if (Object.hasOwn(claims, path)) return claims[path];
  let at: unknown = claims;
  for (const part of path.split('.')) {
    if (!at || typeof at !== 'object' || Array.isArray(at) || !Object.hasOwn(at, part)) return undefined;
    at = (at as Record<string, unknown>)[part];
  }
  return at;
}

const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : typeof v === 'number' ? String(v) : null);

/** What the provider says about a person, as TinyWebUI takes it. */
export interface OidcIdentity {
  externalId: string;
  email: string | null;
  name: string | null;
  groups: string[];
}

/** The identity in a set of claims, or null without the id claim. */
export function identityOf(claims: Record<string, unknown>, s: Pick<OidcSettings, 'oidcIdClaim' | 'oidcEmailClaim' | 'oidcNameClaim' | 'oidcGroupsClaim'>): OidcIdentity | null {
  const externalId = text(claimAt(claims, s.oidcIdClaim), 256);
  if (!externalId) return null;
  const rawGroups = claimAt(claims, s.oidcGroupsClaim);
  const groups = (Array.isArray(rawGroups) ? rawGroups : typeof rawGroups === 'string' ? [rawGroups] : [])
    .filter((g): g is string => typeof g === 'string' && g.length > 0).slice(0, 500);
  // An address the provider marks unverified is not taken: an email links to an account here.
  const verified = claims.email_verified !== false;
  const email = verified ? text(claimAt(claims, s.oidcEmailClaim), 320)?.toLowerCase() ?? null : null;
  return { externalId, email, name: text(claimAt(claims, s.oidcNameClaim), 200), groups };
}

/** Whether these groups may sign in: anyone, unless oidcAllowedGroups names some. */
export function groupsAllowed(groups: string[], allowed: string[]): boolean {
  return !allowed.length || groups.some((g) => allowed.includes(g));
}

/**
 * The role these groups give: the first role in oidcRoleGroups whose groups
 * they share, else `fallback`; null when oidcRoleGroups is empty, so roles are
 * set here instead. With it set, groups decide at every sign-in, so someone
 * taken out of the admins' group is no longer an admin at their next one.
 */
export function roleFromGroups(groups: string[], roleGroups: Record<string, string[]>, fallback: string): string | null {
  const entries = Object.entries(roleGroups);
  if (!entries.length) return null;
  for (const [role, names] of entries) if (names.some((n) => groups.includes(n))) return role;
  return fallback;
}
