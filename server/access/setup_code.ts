/**
 * The code the first administrator's account needs when other machines may
 * reach the server. Generated into a file beside the database, unless
 * $TINYWEBUI_SETUP_CODE presets one for a scripted install, or says "off".
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { SETUP_PARAM } from '../../shared/signin.ts';
import type { SetupCodeFrom } from '../../shared/api.ts';

const codePath = (dbPath: string) => `${dbPath}.setup-code`;
const fromEnv = () => process.env.TINYWEBUI_SETUP_CODE?.trim() || '';

/** Setup without a code: whoever opens the page first is the administrator. */
export const setupCodeOff = (): boolean => fromEnv().toLowerCase() === 'off';
const preset = () => (setupCodeOff() ? '' : fromEnv());

/** What is wrong with $TINYWEBUI_SETUP_CODE, or null. Never repeats the value. */
export function setupCodeProblem(): string | null {
  // Nothing limits how often a code is tried, so a short one could be guessed.
  return !preset() || /^[\w-]{16,128}$/.test(preset()) ? null
    : 'TINYWEBUI_SETUP_CODE must be 16 to 128 letters, digits, "-" or "_", or "off" for setup without a code';
}

export function readSetupCode(dbPath: string): string {
  if (preset()) return preset();
  if (dbPath === ':memory:') throw new Error('Protected setup requires a database file');
  const code = readFileSync(codePath(dbPath), 'utf8').trim();
  if (!/^[\w-]{43}$/.test(code)) throw new Error('Invalid administrator setup code file');
  return code;
}

export function ensureSetupCode(dbPath: string): void {
  if (preset()) return;
  if (dbPath === ':memory:') throw new Error('Protected setup requires a database file');
  try {
    writeFileSync(codePath(dbPath), randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  readSetupCode(dbPath);
}

export function matchesSetupCode(dbPath: string, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  // Compared as digests, which are the same length whatever was typed.
  const digest = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(value.trim()), digest(readSetupCode(dbPath)));
}

export function removeSetupCode(dbPath: string): void {
  try { unlinkSync(codePath(dbPath)); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
}

/** Where the person setting up finds the code, so the page can say so. */
export function setupCodeFrom(): SetupCodeFrom {
  if (preset()) return 'env';
  // Docker's marker, then Podman's.
  return existsSync('/.dockerenv') || existsSync('/run/.containerenv') ? 'container' : 'server';
}

/**
 * What the log says about creating the first account. The link carries the
 * code after the #, which a browser never sends, so it stays out of a proxy's
 * logs. A preset code is the operator's own secret and is not printed.
 */
export function setupNotice(origin: string, dbPath: string): string {
  if (preset()) return `No administrator yet. Create one at ${origin} with the code in TINYWEBUI_SETUP_CODE.`;
  return `No administrator yet. Create one at ${origin}/#${SETUP_PARAM}=${readSetupCode(dbPath)}`
    + ' (at another address or port, keep everything from the #)';
}
