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
