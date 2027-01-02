// An assistant's long-term memory: shared with the person's other assistants,
// its own, or none. Its own is kept apart both on a server that knows people
// (identity) and on a TinyContext started over stdio, where each assistant gets
// a process and a database; it can be looked through and deleted without ever
// touching the person's.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { McpHub, personaPrincipal } from '../server/mcp.ts';
import { forgetOwnMemory, ownMemory } from '../server/assistant/memory.ts';
import { callManageAssistant, changesAccess } from '../server/assistant/assistant_tool.ts';
import { approvalPolicy } from '../server/assistant/assistant.ts';
import { mandatoryApproval } from '../server/config/approval.ts';
import { isMemoryServer, TINYCONTEXT, TINYSEARCH } from '../server/config/bundled.ts';
import { Store } from '../server/store/index.ts';
import { startMcpHttpServer } from './mcp-http-fixture.js';
import { addMemory } from '../test-fixtures/memory-mcp-server.mjs';

const FIXTURE = fileURLToPath(new URL('../test-fixtures/memory-mcp-server.mjs', import.meta.url));

/** A server that keeps memories by the identity header. */
async function boundMemory(t: TestContext) {
  const stores = new Map<string, string[][]>();
  const server = await startMcpHttpServer({ setup: (s: any, { header }: any) => addMemory(s, (extra: any) => {
    const who = extra.requestInfo?.headers?.[header] ?? 'shared';
    return { read: () => stores.get(who) ?? [], write: (rows: string[][]) => stores.set(who, rows) };
  }) } as any);
  t.after(() => server.close());
  return { stores, requests: server.requests, spec: { url: server.url, identity: { header: 'X-User' }, memory: true } };
}

/** The TinyContext a no-login install starts, with `uvx` standing in for the real one. */
function stdioTinyContext() {
  const dir = mkdtempSync(join(tmpdir(), 'twui-own-memory-'));
  const uvx = join(dir, 'uvx');
  writeFileSync(uvx, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}"\n`);
  chmodSync(uvx, 0o755);
  const shared = join(dir, 'memories.db');
  return { dir, shared, spec: {
    command: 'uvx', args: ['--from', TINYCONTEXT, 'tinycontext'],
    env: { PATH: `${dir}${delimiter}${process.env.PATH}`, TINYCONTEXT_MEMORY_DB_PATH: shared }
  } };
}
const ctx = (persona: string | null) => ({ userId: null, persona }) as any;

test('which servers hold memories: TinyContext, and whatever mcp.json marks', () => {
  assert.equal(isMemoryServer({ command: 'uvx', args: ['--from', TINYCONTEXT, 'tinycontext'] }), true);
  assert.equal(isMemoryServer({ command: 'uvx', args: ['--from', TINYCONTEXT, 'tinycontext'], memory: false }), false);
  assert.equal(isMemoryServer({ command: 'uvx', args: ['--from', TINYSEARCH, 'tinysearch'] }), false);
  assert.equal(isMemoryServer({ url: 'http://x/mcp' }), false);
  assert.equal(isMemoryServer({ url: 'http://x/mcp', memory: true }), true);
  assert.match(new McpHub({}).problems('x', { url: 'http://x/mcp', memory: 'yes' } as any).join(), /memory must be true or false/);
});

test('over stdio, an assistant\'s own memory is a database of its own', { skip: process.platform === 'win32' && 'the stand-in uvx is a shell script' }, async (t) => {
  const { dir, shared, spec } = stdioTinyContext();
  const hub = await new McpHub({ tinycontext: spec }, { principal: () => 'local', dataDir: dir }).connect();
  t.after(() => hub.close());
  assert.deepEqual([hub.isBound('tinycontext'), hub.keepsApart('tinycontext'), hub.isMemory('tinycontext')], [false, true, true]);

  await hub.call('tinycontext__save_memory', { content: 'from me' }, ctx(null));
  assert.deepEqual((await ownMemory(hub, null, 'chef')).map((s) => s.count), [0], 'nothing saved yet');
  assert.ok(!existsSync(join(dir, 'mcp')), 'and no process was started to find that out');

  for (const content of ['one', 'two', 'three']) assert.equal(await hub.call('tinycontext__save_memory', { content }, ctx('chef')), 'saved');
  await hub.call('tinycontext__save_memory', { content: 'coach\'s' }, ctx('coach'));
  assert.equal(await hub.call('tinycontext__recall', {}, ctx(null)), 'from me');
  assert.equal(await hub.call('tinycontext__recall', {}, ctx('chef')), 'one, two, three');
  assert.equal(await hub.call('tinycontext__recall', {}, ctx('coach')), 'coach\'s');

  const [own] = await ownMemory(hub, null, 'chef');
  assert.deepEqual([own!.count, own!.views.map((v) => v.id)], [3, ['memories']], 'its own views only, never the server\'s');
  await forgetOwnMemory(hub, null, 'chef');
  assert.deepEqual(readdirSync(join(dir, 'mcp', 'tinycontext', 'assistants')).length, 1, 'only the coach\'s is left');
  assert.equal(await hub.call('tinycontext__recall', {}, ctx('chef')), 'nothing');
  assert.equal(JSON.parse(readFileSync(shared, 'utf8')).length, 1, 'the person\'s is untouched');
});

test('a server that cannot keep an assistant apart is never asked in its name', async (t) => {
  const { stores, spec } = await boundMemory(t);
  stores.set('shared', [['m1', 'everyone\'s']]);
  const hub = await new McpHub({ mem: { url: spec.url, memory: true } }, { principal: () => 'local' }).connect();
  t.after(() => hub.close());
  assert.equal(hub.keepsApart('mem'), false);
  await assert.rejects(hub.callToolAs('mem', 'delete_memory', { memory_id: 'm1' }, { userId: null, persona: 'chef' }), /does not keep an assistant's memory apart/);
  await forgetOwnMemory(hub, null, 'chef');
  assert.equal(stores.get('shared')!.length, 1);
});

test('saving a memory does not ask; changing one does, unless it is the assistant\'s own and kept apart', async (t) => {
  const { spec } = await boundMemory(t);
  // The same server three ways: people kept apart, everyone in one store, and not marked as memory.
  const hub = await new McpHub({ apart: spec, one: { url: spec.url, memory: true }, other: { ...spec, memory: false } }, { principal: () => 'local' }).connect();
  t.after(() => hub.close());
  const rule = (preset: 'workspace' | 'ask-writes' | 'ask-all', memory: 'own' | 'shared') => (name: string) => approvalPolicy(preset, hub, memory)(name, {});
  const names = ['apart__save_memory', 'apart__delete_memory', 'one__save_memory', 'one__delete_memory', 'other__save_memory', 'other__delete_memory'];
  assert.deepEqual(names.map(rule('workspace', 'shared')), ['auto', null, 'auto', null, null, null]);
  assert.deepEqual(names.map(rule('workspace', 'own')), ['auto', 'auto', 'auto', null, null, null], 'where it cannot be kept apart, it uses the shared memory');
  for (const preset of ['ask-writes', 'ask-all'] as const) assert.ok(names.map(rule(preset, 'own')).every((r) => r === 'ask'), preset);
  // What an admin asks for comes first (tool_executor.ts).
  const must = (cfg: object, all: boolean, role?: string) => mandatoryApproval(cfg, hub, 'apart__save_memory', {}, all, role);
  assert.deepEqual([must({}, false), must({ confirmTools: ['apart__save_memory'] }, false), must({}, true), must({}, false, 'writes')], [false, true, true, true]);
  await hub.detach('apart');
  assert.equal(hub.savesMemory('apart__save_memory'), false);
});

test('the model must say what happens to an assistant\'s memories, and deleting them asks every time', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const forgotten: string[] = [];
  let count: number | null = 2;
  const deps = { store, cfg: () => ({ authMode: 'local' }), roleOf: () => null, userId: null, isRunning: () => false, automations: () => false, rearm: () => {},
    ownMemory: async () => [{ count }], forgetMemory: async (_: unknown, id: string) => { if (count === null) throw new Error('down'); forgotten.push(id); } } as any;
  const make = () => store.assistants.create({ name: 'Chef', memory: 'own' }, {}, null).id;
  const id = make();
  assert.match(await callManageAssistant({ action: 'delete', id }, deps), /has 2 memories of its own\. Ask the user/);
  assert.ok(store.assistants.byId(id));
  assert.match(await callManageAssistant({ action: 'delete', id, memories: 'delete' }, deps), /^Deleted Chef and its memories/);
  assert.deepEqual(forgotten, [id]);
  assert.match(await callManageAssistant({ action: 'delete', id: make(), memories: 'keep' }, deps), /^Deleted Chef\. /);
  assert.equal(forgotten.length, 1);
  count = null;
  const kept = make();
  assert.match(await callManageAssistant({ action: 'delete', id: kept, memories: 'delete' }, deps), /could not all be deleted \(down\), so Chef was kept/);
  assert.ok(store.assistants.byId(kept));
  assert.ok(changesAccess({ action: 'delete', id, memories: 'delete' }));
  assert.ok(!changesAccess({ action: 'delete', id, memories: 'keep' }));
});

test('on the server: none is offered no memory tools; its own is viewed, changed and deleted apart', async (t) => {
  const { stores, requests, spec } = await boundMemory(t);
  const offered: string[][] = [];
  const model = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    offered.push((JSON.parse(body || '{}').tools ?? []).map((x: any) => x.function.name));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  const port = await new Promise<number>((r) => model.listen(0, '127.0.0.1', () => r((model.address() as any).port)));
  t.after(() => { model.closeAllConnections(); model.close(); });
  const { start } = await import('../server/server.ts');
  const srv: any = await start({
    port: 0, host: '127.0.0.1', configFile: false, watch: false, mcpServers: { mem: spec }, dbPath: join(mkdtempSync(join(tmpdir(), 'twui-memory-')), 'db.sqlite'),
    config: { authMode: 'trusted-header', trustedProxyCidrs: ['127.0.0.1/32', '::1/128'], baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', autoTitle: false, access: { newUsers: 'approved' } }
  } as any);
  t.after(() => srv.shutdown());
  const as = (who: string) => async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}${path}`, { method,
      headers: { 'content-type': 'application/json', 'x-tinysuite-user-id': who, ...(who === 'ann' ? { 'x-tinysuite-role': 'admin' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, data: text.startsWith('{') ? JSON.parse(text) : null };
  };
  const ann = as('ann'), bob = as('bob');
  const make = async (def: object) => (await ann('POST', '/api/assistants', { def })).data.id as string;

  const none = await make({ name: 'Blank', memory: 'none' });
  const chef = await make({ name: 'Chef', memory: 'own' });
  assert.deepEqual((await ann('GET', '/api/assistants/tools')).data.servers.map((s: any) => [s.memory, s.ownMemory]), [[true, true]]);
  for (const [id, expected] of [[none, false], [chef, true]] as const) {
    const { chatId } = (await ann('POST', `/api/assistants/${id}/thread`, {})).data;
    offered.length = 0;
    await ann('POST', '/api/chat', { chatId, message: 'hi' });
    assert.equal(offered[0]!.some((n) => n.startsWith('mem__')), expected);
    const choice = (await ann('GET', `/api/chats/${chatId}/tools`)).data;
    assert.equal(choice.servers.length > 0, expected, 'and the Tools menu agrees');
  }

  const base = `/api/assistants/${chef}/memory`;
  assert.deepEqual((await ann('GET', base)).data.servers.map((s: any) => s.count), [0]);
  assert.equal((await bob('GET', base)).status, 404, 'someone else\'s assistant');
  // Ann's identity there, as her assistant's connection gave it.
  const who = requests.map((r: any) => String(r.identity)).find((v: string) => v.endsWith(`#assistant:${chef}`))!.split('#')[0]!;
  const own = personaPrincipal(who, chef);
  stores.set(who, [['p1', 'personal']]);
  stores.set(own, [['c1', 'a'], ['c2', 'b'], ['c3', 'c'], ['c4', 'd'], ['c5', 'e']]);

  const view = `${base}/mem/views/memories`;
  assert.deepEqual((await ann('GET', view)).data.rows.map((r: any) => r.content), ['a', 'b']);
  assert.equal((await ann('GET', `${base}/mem/views/service`)).status, 404, 'the server\'s own page is not an assistant\'s');
  assert.equal((await ann('POST', `${view}/actions/delete`, { row: { id: 'c1' } })).status, 400, 'a delete is confirmed');
  assert.equal((await ann('POST', `${view}/actions/delete`, { row: { id: 'c1' }, confirm: true })).status, 200);
  assert.equal((await bob('POST', `${view}/actions/delete`, { row: { id: 'c2' }, confirm: true })).status, 404);
  assert.equal(stores.get(own)!.length, 4);

  assert.equal((await ann('DELETE', `/api/assistants/${chef}?memories=delete`)).status, 200);
  assert.deepEqual([stores.get(own)!.length, stores.get(who)!.length], [0, 1], 'all of its pages, none of hers');
  const keeper = await make({ name: 'Keeper', memory: 'own' });
  stores.set(personaPrincipal(who, keeper), [['k1', 'kept']]);
  assert.equal((await ann('DELETE', `/api/assistants/${keeper}`)).status, 200);
  assert.equal(stores.get(personaPrincipal(who, keeper))!.length, 1);

  // ?thread=delete takes the caller's own conversation with it, never another person's.
  const team = (await ann('POST', '/api/assistants', { def: { name: 'Team' }, shared: true })).data.id as string;
  const threadOf = async (who: typeof ann) => (await who('POST', `/api/assistants/${team}/thread`, {})).data.chatId as string;
  const [anns, bobs] = [await threadOf(ann), await threadOf(bob)];
  assert.equal((await bob('DELETE', `/api/assistants/${team}?thread=delete`)).status, 403);
  assert.equal((await bob('GET', `/api/chats/${bobs}`)).status, 200, 'refused, so nothing went');
  assert.equal((await ann('DELETE', `/api/assistants/${team}?thread=delete`)).status, 200);
  assert.equal((await ann('GET', `/api/chats/${anns}`)).status, 404);
  const left = await bob('GET', `/api/chats/${bobs}`);
  assert.deepEqual([left.status, left.data.kind ?? null], [200, null], 'his is an ordinary chat');
});
