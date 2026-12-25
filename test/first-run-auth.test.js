import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS, createConfigSource, configProblems } from '../server/config/config.ts';
import { start } from '../server/server.ts';

const dir = mkdtempSync(join(tmpdir(), 'tinywebui-first-run-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('a fresh start offers first-account setup without opening the app', async () => {
  assert.equal(DEFAULTS.authMode, 'multiuser');
  const srv = await start({ port: 0, configFile: false, mcpServers: {}, dbPath: ':memory:',
    config: { retrieval: { mode: 'lexical' } } });
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const me = await (await fetch(`${base}/api/auth/me`)).json();
    assert.equal(me.needsSetup, true);
    assert.equal(me.user, null);
    assert.equal((await fetch(`${base}/api/chats`)).status, 401);
  } finally { await srv.shutdown(); }
});

test('an old password environment variable cannot select local mode', () => {
  const previous = process.env.TINYWEBUI_PASSWORD;
  process.env.TINYWEBUI_PASSWORD = 'old password';
  try {
    const cfg = createConfigSource({ configFile: false }).load({ persistSecret: false });
    assert.equal(cfg.authMode, 'multiuser');
    assert.match(configProblems(cfg).join(), /TINYWEBUI_PASSWORD no longer selects password login/);
  } finally {
    if (previous === undefined) delete process.env.TINYWEBUI_PASSWORD;
    else process.env.TINYWEBUI_PASSWORD = previous;
  }
});

test('explicit local mode cannot bind to a network interface', async () => {
  await assert.rejects(start({ port: 0, host: '0.0.0.0', configFile: false, mcpServers: {}, dbPath: ':memory:',
    config: { authMode: 'local' } }), /limited to loopback/);
});

test('sessionTtlDays is a positive number of days, and the cookie lasts it in whole seconds', async () => {
  const { sessionCookie } = await import('../server/access/auth.ts');
  for (const bad of [0, -1, 'thirty', 5000]) {
    assert.match(configProblems({ ...DEFAULTS, sessionTtlDays: bad }).join(), /sessionTtlDays must be/, String(bad));
  }
  assert.deepEqual(configProblems({ ...DEFAULTS, sessionTtlDays: 1.33 }).filter((p) => /sessionTtlDays/.test(p)), []);
  assert.match(sessionCookie('t', 's', { ttlDays: 1.33 }), /Max-Age=114912(;|$)/);
});

test('protected setup requires the operator code and consumes it on first claim', async () => {
  const { existsSync, statSync } = await import('node:fs');
  const { readSetupCode } = await import('../server/access/setup_code.ts');
  const dbPath = join(dir, 'protected.db');
  const srv = await start({ port: 0, configFile: false, mcpServers: {}, dbPath,
    config: { trustedProxyCidrs: ['127.0.0.1/32'], retrieval: { mode: 'lexical' } } });
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const info = await fetch(base + '/api/auth/me');
    assert.equal(info.headers.get('cache-control'), 'no-store');
    assert.equal((await info.json()).setupCodeRequired, true);
    const code = readSetupCode(dbPath);
    if (process.platform !== 'win32') assert.equal(statSync(dbPath + '.setup-code').mode & 0o777, 0o600);
    const setup = (setupCode) => fetch(base + '/api/auth/setup', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'admin@example.com', password: 'valid admin password', setupCode })
    });
    assert.equal((await setup()).status, 403);
    const results = await Promise.all([setup(code), setup(code)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    assert.equal(existsSync(dbPath + '.setup-code'), false);
  } finally { await srv.shutdown(); }
});

test('successful sign-in upgrades a legacy password hash', async () => {
  const { scryptSync } = await import('node:crypto');
  const { Store } = await import('../server/store/index.ts');
  const dbPath = join(dir, 'legacy-password.db');
  const password = 'legacy account password';
  const salt = Buffer.alloc(16, 5);
  const old = 'scrypt$' + salt.toString('hex') + '$' + scryptSync(password, salt, 32).toString('hex');
  const store = new Store(dbPath);
  const email = 'legacy@example.com';
  store.users.createFirstLocal({ email, passwordHash: old });
  store.close();

  const srv = await start({ port: 0, configFile: false, mcpServers: {}, dbPath, config: { retrieval: { mode: 'lexical' } } });
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password })
    });
    assert.equal(res.status, 200);
    const db = new Store(dbPath);
    try { assert.match(db.users.byEmail(email).password_hash, /^scrypt-v2\$/); }
    finally { db.close(); }
  } finally { await srv.shutdown(); }
});

test('client address resolution walks only trusted proxy hops', async () => {
  const { clientAddress } = await import('../server/access/auth.ts');
  const req = (remoteAddress, forwarded) => ({
    socket: { remoteAddress }, headers: { 'x-forwarded-for': forwarded }
  });
  const trusted = ['10.0.0.0/24'];
  assert.equal(clientAddress(req('198.51.100.10', '192.0.2.1'), trusted), '198.51.100.10');
  assert.equal(clientAddress(req('10.0.0.1', '192.0.2.1, 198.51.100.10, 10.0.0.2'), trusted), '198.51.100.10');
  assert.equal(clientAddress(req('10.0.0.1', 'invalid'), trusted), '10.0.0.1');
});
