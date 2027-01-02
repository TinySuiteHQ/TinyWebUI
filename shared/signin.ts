/**
 * Signing in with an outside provider (authMode 'oidc'): the paths the
 * sign-in page links to, and why a sign-in came back without a session, as
 * the server puts it in the address (`/?signin=expired`) and the page words it.
 */

/** Where the sign-in page's button goes. */
export const OIDC_START_PATH = '/api/auth/oidc/start';
/** The path the provider sends the browser back to; oidcRedirectUri must end in it. */
export const OIDC_CALLBACK_PATH = '/api/auth/oidc/callback';

/** The query parameter that carries a failed sign-in's reason back to the page. */
export const SIGNIN_PARAM = 'signin';

/**
 * The setup link the server logs for a new installation, `/#setup=<code>`.
 * After the # because a browser never sends that part to a server.
 */
export const SETUP_PARAM = 'setup';

/**
 *  expired   the sign-in took too long, or began in another browser
 *  failed    the provider's answer did not check out (the server log says why)
 *  denied    the provider, or oidcAllowedGroups, turned the person away
 *  provider  the provider could not be reached or answered with an error
 *  disabled  the account here is disabled
 */
export const SIGNIN_FAILURES = Object.freeze(['expired', 'failed', 'denied', 'provider', 'disabled'] as const);
export type SigninFailure = typeof SIGNIN_FAILURES[number];

export const isSigninFailure = (v: unknown): v is SigninFailure => (SIGNIN_FAILURES as readonly unknown[]).includes(v);
