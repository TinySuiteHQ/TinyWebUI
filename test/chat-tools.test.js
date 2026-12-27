// The tools one conversation leaves out: kept with the chat, applied to
// everything a turn sends and may run, and never felt outside that chat.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMcpHttpServer } from './mcp-http-fixture.js';
import { buildBackup, importBackup } from '../server/transfer/backup.ts';
import { readToolPrefs } from '../shared/tool_prefs.ts';

const seen = [];
let callNext = null;
let hold = null; // a promise the next reply waits for
const fake = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', async () => {
    if (req.url.endsWith('/models')) { res.writeHead(404); return res.end(); }
    seen.push(JSON.parse(body));
    const delta = callNext
      ? { tool_calls: [{ index: 0, id: `c${seen.length}`, type: 'function', function: { name: callNext, arguments: '{}' } }] } : { content: 'ok' };
    callNext = null;
    await hold;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
  });
});
const port = await new Promise((r) => fake.listen(0, '127.0.0.1', () => r(fake.address().port)));

const more = (server) => server.registerTool('stock', { description: 'What is in.' }, async () => ({ content: [{ type: 'text', text: 'eggs' }] }));
const kitchen = await startMcpHttpServer({ instructions: 'Check the pantry first.', setup: more });
const library = await startMcpHttpServer({ instructions: 'Quote the page number.' });

const dir = mkdtempSync(join(tmpdir(), 'tinywebui-chat-tools-'));
const dbPath = join(dir, 'chats.db');
const { start } = await import('../server/server.ts');
const srv = await start({
  port: 0, host: '127.0.0.1', configFile: false, dbPath,
  mcpServers: { kitchen: { url: kitchen.url }, library: { url: library.url } },
  config: {
    authMode: 'trusted-header', trustedProxyCidrs: ['127.0.0.1/32', '::1/128'],
    baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', autoTitle: false, model: 'everything',
    models: [{ id: 'everything' }, { id: 'meal-time', mcpServers: ['kitchen'] }, { id: 'bare', tools: false }],
    access: { newUsers: 'approved', roles: { user: { features: ['chat', 'model-picker', 'tools'] } } }
  }
});
test.after(async () => { await srv.shutdown(); fake.close(); await kitchen.close(); await library.close(); });

const base = `http://127.0.0.1:${srv.address().port}`;
const as = (who) => async (method, path, body) => {
  const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', 'x-tinysuite-user-id': who }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  let out = null;
  try { out = JSON.parse(text); } catch { /* a stream */ }
  return { status: res.status, body: out, text };
};
const cook = as('sub-cook'), other = as('sub-other');
let n = 0;
/** Sends a message; what the provider saw of it. */
async function turn(chatId, extra = {}, who = cook) {
  const before = seen.length;
  const { status, text } = await who('POST', '/api/chat', { chatId, message: `hi ${++n}`, ...extra });
  assert.equal(status, 200, text);
  const body = seen[before];
  return { mcp: (body.tools || []).map((t) => t.function.name).filter((x) => x.includes('__')).sort(), names: (body.tools || []).map((t) => t.function.name),
    system: JSON.stringify(body.messages.filter((m) => m.role === 'system')), text };
}
const ALL = ['kitchen__stock', 'kitchen__whoami', 'library__whoami'];

test('a chat leaves out a tool and a server; another chat keeps both', async () => {
  assert.deepEqual((await turn('a')).mcp, ALL);
  await turn('b');
  const { status, body } = await cook('PATCH', '/api/chats/a/tools', { disabledServers: ['library'], disabledTools: ['kitchen__stock', 'search_chats'] });
  assert.equal(status, 200);
  assert.deepEqual(body.prefs, { disabledServers: ['library'], disabledTools: ['kitchen__stock', 'search_chats'] });
  // Left out is still listed, to be switched on again.
  assert.deepEqual(body.servers.map((s) => [s.name, s.tools.length]), [['kitchen', 2], ['library', 1]]);

  const a = await turn('a');
  assert.deepEqual(a.mcp, ['kitchen__whoami']);
  assert.ok(!a.names.includes('search_chats'));
  assert.match(a.system, /Check the pantry/);
  assert.doesNotMatch(a.system, /Quote the page/);
  const b = await turn('b');
  assert.deepEqual(b.mcp, ALL);
  assert.match(b.system, /Quote the page/);
});

test('a server whose every tool is left out one by one is not explained either', async () => {
  await cook('PATCH', '/api/chats/b/tools', { disabledTools: ['kitchen__stock', 'kitchen__whoami'] });
  assert.doesNotMatch((await turn('b')).system, /Check the pantry/);
  await cook('PATCH', '/api/chats/b/tools', { disabledTools: [] });
  assert.deepEqual((await turn('b')).mcp, ALL);
});

test('a tool left out does not run, by its full name or its bare one', async () => {
  const before = library.calls.length;
  for (const name of ['library__whoami', 'stock']) {
    callNext = name;
    assert.match((await turn('a')).text, /not available in this turn|unknown tool/);
  }
  assert.equal(library.calls.length, before);
});

test('switching a server off keeps the choices about its tools', async () => {
  await cook('PATCH', '/api/chats/a/tools', { disabledServers: ['library', 'kitchen'] });
  assert.deepEqual((await turn('a')).mcp, []);
  const { body } = await cook('PATCH', '/api/chats/a/tools', { disabledServers: ['library'] });
  assert.ok(body.prefs.disabledTools.includes('kitchen__stock'));
  assert.deepEqual((await turn('a')).mcp, ['kitchen__whoami']);
});

test('another model changes what is available, and the choices stay', async () => {
  await cook('POST', '/api/chats/a/model', { model: 'meal-time' });
  const { body } = await cook('GET', '/api/chats/a/tools');
  assert.deepEqual(body.servers.map((s) => s.name), ['kitchen']);
  assert.deepEqual(body.prefs.disabledServers, ['library']);
  await cook('POST', '/api/chats/a/model', { model: 'bare' });
  assert.equal((await cook('GET', '/api/chats/a/tools')).body.modelTools, false);
  await cook('POST', '/api/chats/a/model', { model: 'everything' });
  assert.deepEqual((await turn('a')).mcp, ['kitchen__whoami']);
});

test('one person cannot read or change what another\'s chat leaves out', async () => {
  assert.equal((await other('GET', '/api/chats/a/tools')).status, 404);
  assert.equal((await other('PATCH', '/api/chats/a/tools', { disabledTools: [] })).status, 404);
  assert.deepEqual((await turn('theirs', {}, other)).mcp, ALL);
  assert.deepEqual((await cook('GET', '/api/chats/a/tools')).body.prefs.disabledServers, ['library']);
  assert.equal((await cook('PATCH', '/api/chats/a/tools', { disabledTools: 'x' })).status, 400);
  // Switching a tool off for everyone is not something a chat's tools menu may do.
  assert.equal((await cook('POST', '/api/tools/toggle', { name: 'kitchen__stock', disabled: true })).status, 403);
});

test('a new chat keeps what was chosen before its first message, from that message on', async () => {
  const tools = { disabledServers: ['kitchen'], disabledTools: [] };
  assert.deepEqual((await turn('fresh', { tools })).mcp, ['library__whoami']);
  assert.deepEqual((await cook('GET', '/api/chats/fresh/tools')).body.prefs, tools);
  // Only the first message brings them: later ones cannot undo what was changed since.
  await cook('PATCH', '/api/chats/fresh/tools', { disabledServers: [] });
  assert.deepEqual((await turn('fresh', { tools })).mcp, ALL);
  assert.deepEqual((await turn('next')).mcp, ALL, 'another new chat starts with everything');
});

test('the context meter weighs what the turn sends, before and after there is a chat', async () => {
  const servers = async (query) => {
    const { body } = await cook('GET', `/api/context${query}`);
    return { names: body.parts.filter((p) => p.kind === 'tools' && p.server).map((p) => p.server).sort(), system: body.parts.find((p) => p.kind === 'system').tokens };
  };
  assert.deepEqual((await servers('?chat=a')).names, ['kitchen']);
  assert.deepEqual((await servers('?chat=next')).names, ['kitchen', 'library']);
  assert.ok((await servers('?chat=a')).system < (await servers('?chat=next')).system);
  const draft = encodeURIComponent(JSON.stringify({ disabledServers: ['kitchen'], disabledTools: [] }));
  assert.deepEqual((await servers(`?tools=${draft}`)).names, ['library']);
});

test('a change while a turn runs counts for the follow-up queued behind it', async () => {
  let go;
  hold = new Promise((r) => { go = r; });
  const before = seen.length;
  const running = cook('POST', '/api/chat', { chatId: 'next', message: 'slow' });
  while (seen.length === before) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await cook('POST', '/api/chats/next/queue', { id: 'q1', kind: 'followup', message: 'and then' })).status, 200);
  await cook('PATCH', '/api/chats/next/tools', { disabledServers: ['library'] });
  hold = null;
  go();
  await running;
  while (seen.length < before + 2) await new Promise((r) => setTimeout(r, 5));
  const sent = seen.slice(before).map((b) => b.tools.map((t) => t.function.name).filter((x) => x.startsWith('library__')).length);
  assert.deepEqual(sent, [1, 0]);
});

test('a fork and a backup take the choices along', async () => {
  const { body: { seqs } } = await cook('GET', '/api/chats/a/questions');
  const fork = await cook('POST', `/api/chats/a/questions/${seqs[0]}/fork`, { at: 'answer' });
  assert.equal(fork.status, 201);
  assert.deepEqual((await cook('GET', `/api/chats/${fork.body.chat.id}/tools`)).body.prefs, (await cook('GET', '/api/chats/a/tools')).body.prefs);

  const { Store } = await import('../server/store/index.ts');
  const { ALL_USERS } = await import('../server/store/scope.ts');
  const from = new Store(dbPath), to = new Store(join(dir, 'restored.db'));
  try {
    const file = JSON.parse(JSON.stringify(buildBackup(from, [from.chats.byId('a')], { userId: ALL_USERS, app: 'test', parts: null })));
    assert.deepEqual(file.chats[0].toolPrefs.disabledServers, ['library']);
    file.chats[0].id = 'c';
    file.chats.push({ ...file.chats[0], id: 'd', toolPrefs: { disabledTools: 'junk' } });
    importBackup(to, file, { userId: null });
    assert.deepEqual(to.chats.toolPrefs('c'), from.chats.toolPrefs('a'));
    assert.deepEqual(to.chats.toolPrefs('d'), { disabledServers: [], disabledTools: [] });
  } finally { from.close(); to.close(); }
});

test('a damaged column is no preferences, not a broken chat', async () => {
  const db = new DatabaseSync(dbPath);
  db.prepare("UPDATE chats SET tool_prefs_json = '{oops' WHERE id = 'b'").run();
  db.close();
  assert.deepEqual((await turn('b')).mcp, ALL);
  assert.equal(readToolPrefs({ disabledTools: [1] }), null);
  assert.deepEqual(readToolPrefs({}), { disabledServers: [], disabledTools: [] });
});

test('a database from before this column opens with every chat leaving nothing out', async () => {
  const { Store, SCHEMA_VERSION } = await import('../server/store/index.ts');
  const file = join(dir, 'old.db');
  const now = new Store(file);
  now.chats.create({ id: 'old', title: 'Old' }, null);
  now.close();
  const db = new DatabaseSync(file);
  db.exec('ALTER TABLE chats DROP COLUMN tool_prefs_json; PRAGMA user_version = 24');
  db.close();
  const upgraded = new Store(file);
  try {
    assert.equal(upgraded.migratedFrom, 24);
    assert.ok(SCHEMA_VERSION > 24);
    assert.equal(upgraded.chats.byId('old').title, 'Old');
    assert.deepEqual(upgraded.chats.toolPrefs('old'), { disabledServers: [], disabledTools: [] });
  } finally { upgraded.close(); }
});
