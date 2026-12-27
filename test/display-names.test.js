// A display name set in the config file: it wins, it locks the Account field,
// it goes away again without a trace, and it shows nobody else's email.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from '../server/server.ts';

const dir = mkdtempSync(join(tmpdir(), 'tinywebui-names-'));
const configFile = join(dir, 'tinywebui.config.json');
const write = (displayNames) => writeFileSync(configFile, JSON.stringify({
  authMode: 'multiuser', sessionSecret: 's'.repeat(64), retrieval: { mode: 'lexical' },
  baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm',
  ...(displayNames ? { access: { displayNames } } : {})
}));
write();
const srv = await start({ port: 0, host: '127.0.0.1', configFile, mcpServers: {}, dbPath: join(dir, 'db'), watch: false });
test.after(async () => { await srv.shutdown(); rmSync(dir, { recursive: true, force: true }); });

async function call(path, cookie, body) {
  const res = await fetch(`http://127.0.0.1:${srv.address().port}${path}`, {
    method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body && JSON.stringify(body)
  });
  return { status: res.status, data: await res.json().catch(() => null), cookie: res.headers.get('set-cookie')?.split(';')[0] };
}

const admin = (await call('/api/auth/setup', null, { email: 'owner@example.com', password: 'owner password' })).cookie;
const { data: invite } = await call('/api/admin/invites', admin, { email: 'anna@example.com' });
const anna = (await call('/api/auth/accept-invite', null, { token: invite.token, email: 'anna@example.com', password: 'anna password' })).cookie;
const me = async () => (await call('/api/auth/me', anna)).data;
const listed = async () => (await call('/api/admin/users', admin)).data.users.find((u) => u.email === 'anna@example.com').name;

test('the file names someone over their own choice, and their own comes back without it', async () => {
  assert.equal((await call('/api/me/name', anna, { name: 'Own' })).status, 200);
  assert.deepEqual([(await me()).user.name, (await me()).nameFromConfig], ['Own', false]);

  write({ 'Anna@Example.com': 'From file' });
  assert.equal(await srv.reload('test'), true);
  assert.deepEqual([(await me()).user.name, (await me()).nameFromConfig], ['From file', true]);
  assert.equal((await me()).user.email, 'anna@example.com');
  assert.equal(await listed(), 'From file');
  assert.equal((await call('/api/me/name', anna, { name: 'Again' })).status, 409);

  write();
  assert.equal(await srv.reload('test'), true);
  assert.deepEqual([(await me()).user.name, (await me()).nameFromConfig], ['Own', false]);
  assert.equal(await listed(), 'Own');
});

test('only an admin sees the list of names, which holds emails', async () => {
  write({ 'owner@example.com': 'Boss' });
  assert.equal(await srv.reload('test'), true);
  assert.equal((await call('/api/config', admin)).data.access.displayNames['owner@example.com'], 'Boss');
  const seen = await call('/api/config', anna);
  assert.equal(seen.status, 200);
  assert.doesNotMatch(JSON.stringify(seen.data), /owner@example\.com/);
});
