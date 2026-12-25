import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';

const codePath = (dbPath: string) => `${dbPath}.setup-code`;

export function readSetupCode(dbPath: string): string {
  if (dbPath === ':memory:') throw new Error('Protected setup requires a database file');
  const code = readFileSync(codePath(dbPath), 'utf8').trim();
  if (!/^[\w-]{43}$/.test(code)) throw new Error('Invalid administrator setup code file');
  return code;
}

export function ensureSetupCode(dbPath: string): void {
  if (dbPath === ':memory:') throw new Error('Protected setup requires a database file');
  try {
    writeFileSync(codePath(dbPath), randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  readSetupCode(dbPath);
}

export function matchesSetupCode(dbPath: string, value: unknown): boolean {
  if (typeof value !== 'string' || !/^[\w-]{43}$/.test(value.trim())) return false;
  return timingSafeEqual(Buffer.from(value.trim()), Buffer.from(readSetupCode(dbPath)));
}

export function removeSetupCode(dbPath: string): void {
  try { unlinkSync(codePath(dbPath)); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
}
