// The MCP page's structured API: add, edit, remove and test a server without
// touching the JSON, and without the JSON losing anything it held.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMcpHttpServer } from './mcp-http-fixture.js';

const TOY = join(dirname(fileURLToPath(import.meta.url)), '..', 'test-fixtures', 'toy-mcp-server.mjs');
const kitchen = await startMcpHttpServer({ header: 'authorization' });
const library = await startMcpHttpServer();

const dir = mkdtempSync(join(tmpdir(), 'tinywebui-mcp-api-'));
const file = join(dir, 'mcp.json');
process.env.TINYWEBUI_CONFIG = join(dir, 'config.json');
process.env.TINYWEBUI_MCP = file;
process.env.TINYWEBUI_DB = join(dir, 'chats.db');
process.env.KITCHEN_TOKEN = 'from-the-environment';

const SECRET = 'sk-very-secret-value-123456';
const START = {
  $comment: 'ours',
  mcpServers: {
    kitchen: {
      url: kitchen.url, headers: { Authorization: 'Bearer ${KITCHEN_TOKEN}', 'X-Key': SECRET }, note: 'kept', siteIcons: false, hiddenTools: ['nothing']
    },
    library: { url: library.url },
    toy: { command: process.execPath, args: [TOY, '--api-key', SECRET], env: { TOY_URL: 'https://toy.local', TOY_TOKEN: SECRET }, disabled: true }
  }
};
const reset = () => writeFileSync(file, JSON.stringify(START, null, 2));
reset();

const { start } = await import('../server/server.ts');
const srv = await start({ port: 0, host: '127.0.0.1', watch: false, config: { authMode: 'local' } });
const base = `http://127.0.0.1:${srv.address().port}`;
test.after(async () => { await srv.shutdown(); await kitchen.close(); await library.close(); });

const call = async (method, path, body) => {
  const res = await fetch(`${base}${path}`, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const onDisk = () => JSON.parse(readFileSync(file, 'utf8'));
const status = async () => Object.fromEntries((await call('GET', '/api/tools')).body.servers.map((s) => [s.name, s]));
const opened = (server) => server.requests.filter((r) => r.method === 'initialize').length;

test('the list masks credentials and shows references and plain settings', async () => {
  const { body } = await call('GET', '/api/mcp/servers');
  assert.ok(!JSON.stringify(body).includes(SECRET));
  const by = Object.fromEntries(body.servers.map((s) => [s.name, s]));
  assert.deepEqual(by.kitchen.headers, [{ name: 'Authorization', value: 'Bearer ${KITCHEN_TOKEN}' }, { name: 'X-Key', value: null }]);
  assert.deepEqual(by.kitchen.otherFields, ['note']);
  assert.deepEqual(by.toy.env, [{ name: 'TOY_URL', value: 'https://toy.local' }, { name: 'TOY_TOKEN', value: null }]);
  assert.deepEqual(by.toy.args.map((a) => a.hidden), [false, false, true]);
});

test('an edit keeps what it does not name, and reconnects only that server', async () => {
  const before = [opened(kitchen), opened(library)];
  const { body: list } = await call('GET', '/api/mcp/servers');
  const { status: code, body } = await call('PATCH', '/api/mcp/servers/kitchen', { server: { headers: { 'X-New': 'yes' }, siteIcons: null }, revision: list.revision });
  assert.equal(code, 200);
  assert.notEqual(body.revision, list.revision);
  const saved = onDisk();
  assert.equal(saved.$comment, 'ours');
  assert.deepEqual(saved.mcpServers.kitchen, {
    url: kitchen.url, headers: { Authorization: 'Bearer ${KITCHEN_TOKEN}', 'X-Key': SECRET, 'X-New': 'yes' }, note: 'kept', hiddenTools: ['nothing']
  });
  assert.deepEqual([opened(kitchen), opened(library)], [before[0] + 1, before[1]]);
  assert.equal((await status()).kitchen.status, 'ok');
  assert.equal(kitchen.requests.at(-1).identity, 'Bearer from-the-environment');
});

test('a masked argument is kept by its place while others change', async () => {
  const { status: code } = await call('PATCH', '/api/mcp/servers/toy', { server: { args: [TOY, '--verbose', '--api-key', { keep: 2 }], env: { TOY_URL: null } } });
  assert.equal(code, 200);
  assert.deepEqual(onDisk().mcpServers.toy.args, [TOY, '--verbose', '--api-key', SECRET]);
  assert.deepEqual(onDisk().mcpServers.toy.env, { TOY_TOKEN: SECRET });
  assert.equal((await call('PATCH', '/api/mcp/servers/toy', { server: { args: [{ keep: 9 }] } })).status, 400);
});

test('a save from an older copy is refused, whichever way it is made', async () => {
  const { body: raw } = await call('GET', '/api/mcp');
  assert.equal((await call('PATCH', '/api/mcp/servers/library', { server: { disabled: true }, revision: raw.revision })).status, 200);
  const now = readFileSync(file, 'utf8');
  assert.equal((await call('PATCH', '/api/mcp/servers/library', { server: { disabled: false }, revision: raw.revision })).status, 412);
  assert.equal((await call('POST', '/api/mcp', { text: raw.text, revision: raw.revision })).status, 412);
  assert.equal((await call('DELETE', `/api/mcp/servers/library?revision=${raw.revision}`)).status, 412);
  assert.equal(readFileSync(file, 'utf8'), now);
});

test('disabling keeps the entry; enabling brings its tools back in place', async () => {
  const names = async () => (await call('GET', '/api/mcp')).status && (await call('GET', '/api/tools')).body.servers.flatMap((s) => s.tools.map((t) => t.name));
  assert.equal((await status()).library.status, 'disabled');
  assert.equal(onDisk().mcpServers.library.url, library.url);
  assert.deepEqual(await names(), ['kitchen__whoami']);
  await call('PATCH', '/api/mcp/servers/library', { server: { disabled: false } });
  assert.equal('disabled' in onDisk().mcpServers.library, false);
  assert.deepEqual(await names(), ['kitchen__whoami', 'library__whoami']);
});

test('a local and a remote server can be added, changed as JSON, and removed', async () => {
  const local = await call('POST', '/api/mcp/servers', { name: 'echo', server: { command: process.execPath, args: [TOY] } });
  assert.equal(local.status, 201);
  const remote = await call('POST', '/api/mcp/servers', { name: 'far', server: { url: library.url, headers: { Authorization: 'Bearer literal-secret' } } });
  assert.equal(remote.status, 201);
  assert.match(remote.body.notes.join(), /Authorization is stored as plain text/);
  assert.equal((await status()).echo.status, 'ok');

  const { body: raw } = await call('GET', '/api/mcp');
  const edited = JSON.parse(raw.text);
  edited.mcpServers.far.transport = 'http';
  edited.mcpServers.far.custom = { a: 1 };
  assert.equal((await call('POST', '/api/mcp', { text: JSON.stringify(edited), revision: raw.revision })).status, 200);
  assert.deepEqual((await call('GET', '/api/mcp/servers')).body.servers.find((s) => s.name === 'far').otherFields, ['custom']);

  assert.equal((await call('POST', '/api/mcp/servers', { name: 'echo', server: { command: 'x' } })).status, 409);
  assert.equal((await call('DELETE', '/api/mcp/servers/echo')).status, 200);
  assert.equal((await call('DELETE', '/api/mcp/servers/far')).status, 200);
  assert.deepEqual(Object.keys(onDisk().mcpServers), ['kitchen', 'library', 'toy']);
  assert.equal((await status()).echo, undefined);
  assert.equal((await call('DELETE', '/api/mcp/servers/echo')).status, 404);
});

test('an entry the hub would not connect is refused, and nothing is written', async () => {
  const now = readFileSync(file, 'utf8');
  for (const [name, server] of [
    ['bad name', { url: 'http://x/mcp' }], ['mcpServers', { url: 'http://x/mcp' }], ['a', {}], ['a', { command: 'x', url: 'http://x' }],
    ['a', { url: 'ftp://x' }], ['a', { command: 'x', identity: { header: 'X-User' } }], ['a', { url: 'http://x', serve: {} }],
    ['a', { url: 'http://x', hiddenTools: [1] }], ['a', { url: 'http://x', headers: { 'X-A': 'two\nlines' } }]
  ]) assert.equal((await call('POST', '/api/mcp/servers', { name, server })).status, 400, JSON.stringify(server));
  assert.equal((await call('PATCH', '/api/mcp/servers/toy', { server: { url: 'http://x' } })).status, 400);
  assert.equal(readFileSync(file, 'utf8'), now);
});

test('a test connects on the side, saves nothing, and uses the saved credentials', async () => {
  const now = readFileSync(file, 'utf8');
  const live = Object.keys(await status());
  const fresh = await call('POST', '/api/mcp/servers/test', { name: 'new', server: { command: process.execPath, args: [TOY] } });
  assert.equal(fresh.body.ok, true);
  assert.ok(fresh.body.tools.some((t) => t.name === 'echo'));

  const saved = await call('POST', '/api/mcp/servers/test', { base: 'kitchen', server: {} });
  assert.equal(saved.body.ok, true);
  assert.equal(kitchen.requests.findLast((r) => r.method === 'tools/list').identity, 'Bearer from-the-environment');

  const failed = await call('POST', '/api/mcp/servers/test', { name: 'new', server: { command: 'no-such-program-here' } });
  assert.equal(failed.body.ok, false);
  assert.match(failed.body.error, /was not found/);
  assert.equal(readFileSync(file, 'utf8'), now);
  assert.deepEqual(Object.keys(await status()), live);
});

test('a file that is not JSON is reported and never overwritten', async () => {
  const good = readFileSync(file, 'utf8');
  writeFileSync(file, '{ "mcpServers": ');
  const { body } = await call('GET', '/api/mcp/servers');
  assert.match(body.error, /not valid JSON/);
  assert.equal((await call('POST', '/api/mcp/servers', { name: 'a', server: { url: 'http://x/mcp' } })).status, 400);
  assert.equal(readFileSync(file, 'utf8'), '{ "mcpServers": ');
  writeFileSync(file, good);
});

test('Retry opens a connected server again, and leaves the others alone', async () => {
  const before = [opened(kitchen), opened(library)];
  assert.equal((await call('POST', '/api/mcp/servers/library/retry')).status, 200);
  assert.deepEqual([opened(kitchen), opened(library)], [before[0], before[1] + 1]);
});

test('servers set in code are shown, and can be neither changed nor tried out', async () => {
  const locked = await start({ port: 0, host: '127.0.0.1', configFile: false, watch: false, dbPath: join(dir, 'code.db'), config: { authMode: 'local' }, mcpServers: { library: { url: library.url } } });
  const at = `http://127.0.0.1:${locked.address().port}`;
  try {
    const list = await (await fetch(`${at}/api/mcp/servers`)).json();
    assert.equal(list.locked, true);
    assert.equal(list.servers[0].name, 'library');
    const send = (method, path, body) => fetch(`${at}${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.status);
    assert.equal(await send('POST', '/api/mcp/servers', { name: 'a', server: { url: 'http://x/mcp' } }), 409);
    assert.equal(await send('PATCH', '/api/mcp/servers/library', { server: { disabled: true } }), 409);
    assert.equal(await send('DELETE', '/api/mcp/servers/library', {}), 409);
    assert.equal(await send('POST', '/api/mcp/servers/test', { name: 'a', server: { command: process.execPath } }), 409);
  } finally { await locked.shutdown(); }
});
