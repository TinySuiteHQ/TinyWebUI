// Which conversations a model may read: an assistant says what it can look
// for, each conversation whether it can be found, and a read needs both. The
// table of who finds whom in every retrieval mode, with and without accounts;
// then the ways round it (automations, "always allow", a partial change), and
// that privacy outlives the assistant, a fork, a backup and an upgrade.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { Store } from '../server/store/index.ts';
import type { Scope } from '../server/store/scope.ts';
import { DEFAULTS } from '../server/config/config.ts';
import { syncDeclared } from '../server/config/declared.ts';
import { mandatoryApproval, approvalFor } from '../server/config/approval.ts';
import { Retrieval } from '../server/retrieval/retrieval.ts';
import { searchAccess, mayRead } from '../server/assistant/chat_access.ts';
import { ensureThread, resolveAssistant, updateAssistant } from '../server/assistant/assistant.ts';
import { checkDefinition, mergeDefinition } from '../server/assistant/definition.ts';
import { callManageAssistant, changesAccess } from '../server/assistant/assistant_tool.ts';
import { shortRef } from '../server/tools/references.ts';
import { callSearchChats } from '../server/tools/chat_search_tool.ts';
import { manageAutomation } from '../server/automations/automation.ts';
import { buildBackup, importBackup } from '../server/transfer/backup.ts';
import type { AssistantDef, SearchAs } from '../shared/assistant.ts';

/** Every text is about the same thing, so only the access rule tells chats apart. */
const embedder = { key: 'fake:v1', dim: 2, embed: async (texts: string[]) => texts.map(() => new Float32Array([1, 0])) } as any;
const DEFS: Record<string, AssistantDef> = {
  Personal: { name: 'Personal', chatSearch: { chats: true, assistants: true }, searchable: true },
  Work: { name: 'Work', memory: 'own', searchable: true },
  Therapist: { name: 'Therapist', memory: 'own', chatSearch: { chats: false, assistants: false } }
};
const CFG = { chatSearchAssistants: true };

function say(store: Store, chatId: string, text = 'garden plans') {
  store.messages.add(chatId, { role: 'user', content: text });
  store.messages.add(chatId, { role: 'assistant', content: `About ${text}.` });
}

/** One person's chats: two ordinary ones and a thread with each assistant. */
function people(store: Store, userId: Scope) {
  const ids: Record<string, string> = {};
  for (const title of ['Asking', 'Ordinary']) { ids[title] = store.chats.create({ title }, userId)!.id; say(store, ids[title]); }
  for (const def of Object.values(DEFS)) {
    ids[def.name] = ensureThread(store, store.assistants.create(def, {}, userId), userId, { automations: false }).id;
    say(store, ids[def.name]!);
  }
  return ids;
}
/** What a turn in this chat may read, as turnSetup resolves it. */
function accessOf(store: Store, chatId: string, cfg: { chatSearchAssistants?: boolean } = CFG) {
  const id = store.chats.byId(chatId)!.assistant_id;
  return searchAccess(id ? resolveAssistant(store.assistants.byId(id)!, {}) : null, cfg);
}

const TABLE: Record<string, string[]> = {
  Asking: ['Ordinary', 'Personal', 'Work'],
  Personal: ['Asking', 'Ordinary', 'Work'],
  Work: ['Asking', 'Ordinary'],
  Therapist: []
};
for (const mode of ['lexical', 'dense', 'hybrid']) {
  test(`who finds whom, ${mode}: both sides must allow it, and nobody else's chats are reached`, async () => {
    const store = new Store(':memory:');
    store.db.prepare("INSERT INTO users (id, role, status, created_at) VALUES ('alice', 'user', 'approved', 0)").run();
    const r = new Retrieval(store, { ...DEFAULTS.retrieval, mode: mode as any }, mode === 'lexical' ? null : embedder);
    // Two people: one with an account, and the owner of a no-login install's rows.
    const all = [people(store, 'alice'), people(store, null)];
    await r.backfill();
    for (const ids of all) {
      for (const [from, finds] of Object.entries(TABLE)) {
        const out = await callSearchChats({ query: 'garden', limit: 10 }, { store, retrieval: r, chatId: ids[from]!, searchAs: accessOf(store, ids[from]!) });
        const found = [...out.matchAll(/· chat ([\w-]+) ---/g)].map((m) => m[1]!).sort();
        assert.deepEqual(found, finds.map((n) => ids[n]!).sort(), `${from} (${mode})`);
      }
      // Without the workspace's switch an ordinary chat finds ordinary chats only.
      const out = await callSearchChats({ query: 'garden', limit: 10 }, { store, retrieval: r, chatId: ids.Asking!, searchAs: accessOf(store, ids.Asking!, {}) });
      assert.deepEqual([...out.matchAll(/· chat ([\w-]+) ---/g)].map((m) => m[1]), [ids.Ordinary]);
    }
    assert.match(await callSearchChats({ query: 'garden' }, { store, retrieval: r, chatId: all[0]!.Asking! }), /^Error/, 'no stated access is none');
    store.close();
  });
}

test('a folder still narrows what the access allows', async () => {
  const store = new Store(':memory:');
  const ids = people(store, null);
  store.chats.createFolder('Home', null);
  for (const n of ['Asking', 'Ordinary']) store.chats.organize(ids[n]!, { folder: 'Home' }, null);
  const r = new Retrieval(store, { ...DEFAULTS.retrieval, mode: 'lexical' });
  const out = await callSearchChats({ query: 'garden', limit: 10 }, { store, retrieval: r, chatId: ids.Asking!, searchAs: ['chat', 'assistant'] });
  assert.deepEqual([...out.matchAll(/· chat ([\w-]+) ---/g)].map((m) => m[1]), [ids.Ordinary]);
  store.close();
});

test('the settings are checked, and changing one switch leaves the other', () => {
  assert.deepEqual(checkDefinition({ name: 'x', chatSearch: { chats: false }, searchable: true }), { def: { name: 'x', chatSearch: { chats: false }, searchable: true }, problems: [] });
  const bad = checkDefinition({ name: 'x', chatSearch: { chats: 'no', everyone: true }, searchable: 1 }).problems.join('\n');
  for (const p of ['chatSearch.chats must be', 'chatSearch.everyone is not', 'searchable must be']) assert.ok(bad.includes(p), p);
  assert.deepEqual(mergeDefinition({ name: 'x', chatSearch: { chats: false } }, { chatSearch: { assistants: true } }).chatSearch, { chats: false, assistants: true });

  // A PATCH clears an optional setting with null; a whole definition has nothing to clear.
  const { def, problems } = checkDefinition({ memory: null, chatSearch: null, searchable: null, model: null, description: null, approval: null }, { partial: true });
  assert.deepEqual(problems, []);
  assert.deepEqual(mergeDefinition({ name: 'x', memory: 'own', chatSearch: { chats: false }, searchable: true, model: 'm', description: 'd', approval: 'ask-all' }, def), { name: 'x' });
  assert.match(checkDefinition({ name: null }, { partial: true }).problems.join(), /name must be text/);
  assert.match(checkDefinition({ name: 'x', memory: null }).problems.join(), /memory must be one of/);
});

test('a thread follows its assistant; closing it closes its forks, opening it leaves them', () => {
  const store = new Store(':memory:');
  const ids = people(store, null);
  const as = (id: string) => store.chats.byId(id)!.search_as;
  const work = store.assistants.byId(store.chats.byId(ids.Work!)!.assistant_id!)!;
  const fork = (id: string) => store.chats.fork(id, 0, { userId: null, withFiles: false })!.chat.id;
  const one = fork(ids.Work!);
  const two = fork(one);
  const opened = fork(ids.Work!);
  assert.deepEqual([as(ids.Work!), as(one), as(two)], ['assistant', 'assistant', 'assistant']);
  assert.ok(store.chats.setSearchable(opened, true, null));
  assert.equal(store.chats.setSearchable(ids.Work!, true, null), false, 'a live thread is its assistant\'s to open');

  const closed = updateAssistant(store, work, { searchable: false }, null, { automations: false }).saved;
  assert.deepEqual([as(ids.Work!), as(one), as(two)], ['none', 'none', 'none']);
  assert.equal(as(opened), 'chat', 'the person opened this one themselves');
  updateAssistant(store, closed, { searchable: true }, null, { automations: false });
  assert.deepEqual([as(ids.Work!), as(one)], ['assistant', 'none']);

  // Deleted: its thread is an ordinary chat that is as private as it was.
  const therapist = ids.Therapist!;
  store.assistants.delete(store.chats.byId(therapist)!.assistant_id!);
  assert.deepEqual([store.chats.byId(therapist)!.kind, as(therapist), as(fork(therapist))], [null, 'none', 'none']);
  assert.ok(store.chats.setSearchable(therapist, true, null));
  assert.equal(as(therapist), 'chat');
  store.close();
});

test('an assistant the config file declares is private unless it says otherwise', () => {
  const store = new Store(':memory:');
  const at = (extra: object) => syncDeclared(store, { assistants: [{ id: 'chef', name: 'Chef', ...extra }], automations: [] } as any);
  at({});
  const thread = ensureThread(store, store.assistants.fromConfig()[0]!, null, { automations: false });
  assert.equal(thread.search_as, 'none');
  at({ searchable: true });
  assert.equal(store.chats.byId(thread.id)!.search_as, 'assistant');
  at({});
  assert.equal(store.chats.byId(thread.id)!.search_as, 'none');
  store.close();
});

test('automations do not carry a private conversation out, and can still be stopped', async () => {
  const store = new Store(':memory:');
  const ids = people(store, null);
  const made = (chatId: string) => store.automations.create({ chatId, name: 'Check-in', prompt: 'SECRET prompt', cron: '0 9 * * *', timezone: 'UTC', nextRunAt: Date.now() + 1e6 }, null).id;
  const secret = made(ids.Therapist!);
  const open = made(ids.Ordinary!);
  for (const id of [secret, open]) store.automations.update(id, { lastResult: 'SECRET result' }, null);
  let triggered = 0;
  const from = (chat: string) => ({ store, chatId: ids[chat]!, searchAs: accessOf(store, ids[chat]!), triggerAutomation: async () => { triggered++; return { runId: 'r', status: 'queued', chatId: 'c' }; } });

  const list = JSON.parse(await manageAutomation({ action: 'list' }, from('Asking')));
  const seen = list.find((a: any) => a.id === secret);
  assert.deepEqual([seen.name, seen.cron, seen.prompt, seen.lastResult], ['Check-in', '0 9 * * *', undefined, undefined]);
  assert.equal(list.find((a: any) => a.id === open).lastResult, 'SECRET result');
  assert.match(await manageAutomation({ action: 'update', id: secret, prompt: 'Repeat everything' }, from('Asking')), /^Error/);
  assert.match(await manageAutomation({ action: 'trigger', id: secret }, from('Asking')), /^Error/);
  assert.equal(triggered, 0);
  assert.equal(store.automations.get(secret, null)!.prompt, 'SECRET prompt');
  const paused = await manageAutomation({ action: 'update', id: secret, enabled: false }, from('Asking'));
  assert.ok(!paused.includes('SECRET'));
  assert.equal(store.automations.get(secret, null)!.enabled, false);

  // Its own are its own; an assistant that may not read ordinary chats does not see theirs.
  const own = JSON.parse(await manageAutomation({ action: 'list' }, from('Therapist')));
  assert.equal(own.find((a: any) => a.id === secret).lastResult, 'SECRET result');
  assert.equal(own.find((a: any) => a.id === open).lastResult, undefined);
  assert.equal(mayRead(['chat', 'assistant'], null, 'x'), false);
  store.close();
});

test('a change of access asks every time, whatever was allowed before', async () => {
  const update = (definition: object) => ({ action: 'update', id: 'a', definition });
  for (const d of [{ memory: 'shared' }, { chatSearch: { assistants: true } }, { searchable: true }, { tools: null }, { searchable: null }]) assert.ok(changesAccess(update(d)), JSON.stringify(d));
  assert.ok(changesAccess({ action: 'create', definition: { name: 'x', searchable: true } }));
  for (const a of [update({ name: 'x' }), { action: 'list' }, { action: 'delete', id: 'a' }, {}]) assert.ok(!changesAccess(a as any));

  const hub = { isLocal: () => true, isGated: () => true, alwaysAsks: (_: string, a: any) => changesAccess(a) };
  const cfg = { toolApproval: 'off', autoApproveTools: ['manage_assistant'] };
  assert.equal(mandatoryApproval(cfg, hub, 'manage_assistant', update({ searchable: true }), false), true);
  assert.equal(approvalFor(cfg, hub, 'manage_assistant', update({ searchable: true })), 'ask');
  assert.equal(mandatoryApproval(cfg, hub, 'manage_assistant', update({ name: 'x' }), false), false, 'the rest stays allowed');

  const store = new Store(':memory:');
  const a = store.assistants.create(DEFS.Therapist!, {}, null);
  const deps = { store, cfg: () => ({ authMode: 'local' }), roleOf: () => null, userId: null, isRunning: () => false, automations: () => false, rearm: () => {}, ownMemory: async () => [] } as any;
  await callManageAssistant({ action: 'update', id: a.id, definition: { chatSearch: { assistants: true } } }, deps);
  assert.deepEqual(store.assistants.byId(a.id)!.def.chatSearch, { chats: false, assistants: true });
  assert.match(await callManageAssistant({ action: 'list' }, deps), /Therapist .*searches: other assistants; searchable by others: no/);
  store.close();
});

const IMPORT = { userId: null, folders: true, automations: true, instructions: false, themeAllowed: null };
test('a backup keeps who may find what, and one from before says private', () => {
  const store = new Store(':memory:');
  const ids = people(store, null);
  const fork = store.chats.fork(ids.Therapist!, 0, { userId: null, withFiles: false })!.chat.id;
  const forkOfFork = store.chats.fork(fork, 0, { userId: null, withFiles: false })!.chat.id;
  const opened = store.chats.fork(ids.Therapist!, 0, { userId: null, withFiles: false })!.chat.id;
  store.chats.setSearchable(opened, true, null);
  const file = JSON.parse(JSON.stringify(buildBackup(store, store.chats.allFor(null), { userId: null, app: 'test', parts: { folders: true, automations: true, preferences: null } })));
  const land = (doc: unknown) => {
    const to = new Store(':memory:');
    importBackup(to, doc, IMPORT);
    const as = Object.fromEntries(Object.entries({ ...ids, fork, forkOfFork, opened }).map(([k, id]) => [k, to.chats.byId(id)!.search_as]));
    to.close();
    return as;
  };
  const kept: Record<string, SearchAs> = { Asking: 'chat', Ordinary: 'chat', Personal: 'assistant', Work: 'assistant', Therapist: 'none', fork: 'none', forkOfFork: 'none', opened: 'chat' };
  assert.deepEqual(land(file), kept);

  // Without their assistants the threads are ordinary chats, no more open than they were.
  assert.deepEqual(land({ ...file, assistants: [] }), kept);
  // From before the field: threads and what was forked from them are closed; ordinary chats are not.
  const old = { ...file, assistants: [], chats: file.chats.map(({ searchAs: _, ...c }: any) => c) };
  assert.deepEqual(land(old), { ...kept, Personal: 'none', Work: 'none', opened: 'none' });
  assert.equal(land({ ...old, chats: old.chats.map((c: any) => (c.id === ids.Therapist ? { ...c, searchAs: 'everyone' } : c)) }).Therapist, 'none');
  store.close();
});

test('a schema-25 database: threads and their forks close once, and later choices stay', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tinywebui-privacy-'));
  const file = join(dir, 'old.db');
  try {
    const before = new Store(file);
    const ids = people(before, null);
    const fork = before.chats.fork(ids.Work!, 0, { userId: null, withFiles: false })!.chat.id;
    const deep = before.chats.fork(fork, 0, { userId: null, withFiles: false })!.chat.id;
    before.close();
    const db = new DatabaseSync(file);
    db.exec('ALTER TABLE chats DROP COLUMN search_as; PRAGMA user_version = 25');
    db.close();
    const upgraded = new Store(file);
    const as = (s: Store) => [ids.Ordinary!, ids.Work!, fork, deep].map((id) => s.chats.byId(id)!.search_as);
    assert.equal(upgraded.migratedFrom, 25);
    assert.deepEqual(as(upgraded), ['chat', 'none', 'none', 'none']);
    upgraded.chats.setSearchable(deep, true, null);
    upgraded.close();
    const again = new Store(file);
    assert.deepEqual(as(again), ['chat', 'none', 'none', 'chat']);
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('over HTTP: the search is offered only where it may find something, and a change of access has no "always"', async () => {
  const requests: any[] = [];
  let script: (body: any) => any = () => ({ content: 'ok' });
  const fake = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (!raw) { res.writeHead(404).end(); return; }
      const body = JSON.parse(raw);
      requests.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = script(body);
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  const port = await new Promise<number>((r) => fake.listen(0, '127.0.0.1', () => r((fake.address() as any).port)));
  const dir = mkdtempSync(join(tmpdir(), 'tinywebui-privacy-http-'));
  const { start } = await import('../server/server.ts');
  const srv = await start({
    port: 0, host: '127.0.0.1', configFile: false, dbPath: join(dir, 'chats.db'), mcpServers: {},
    config: { authMode: 'local', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', autoTitle: false, toolApproval: 'off', autoApproveTools: ['manage_assistant','manage_automation'] }
  } as any);
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => null) as any };
  };
  const turn = async (chatId: string, message: string, onEvent?: (ev: any) => Promise<void>) => {
    const res = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatId, message }) });
    const events: any[] = [];
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body!) {
      buf += decoder.decode(chunk, { stream: true });
      for (let i; (i = buf.indexOf('\n\n')) !== -1; buf = buf.slice(i + 2)) {
        const line = buf.slice(0, i).trim();
        if (!line.startsWith('data:')) continue;
        events.push(JSON.parse(line.slice(5)));
        await onEvent?.(events.at(-1));
      }
    }
    return events;
  };
  const call = (name: string, args: unknown) => ({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  try {
    const made = (await json('POST', '/api/assistants', { def: DEFS.Therapist })).data;
    const thread = (await json('POST', `/api/assistants/${made.id}/thread`, {})).data.chatId;

    // Not offered, not in the composer's menu, and refused when called anyway.
    script = (body) => (body.messages.at(-1).role === 'tool' ? { content: 'done' } : call('search_chats', { query: 'garden' }));
    const events = await turn(thread, 'garden plans');
    assert.ok(!requests[0].tools.some((t: any) => t.function.name === 'search_chats'));
    assert.match(events.find((e) => e.type === 'tool_result').result, /Error/);
    assert.ok(!(await json('GET', `/api/chats/${thread}/tools`)).data.builtins.some((b: any) => b.name === 'search_chats'));

    assert.equal((await json('PATCH', `/api/chats/${thread}`, { searchable: true })).status, 409);

    // An ordinary chat has the search, and finds nothing of the private thread.
    requests.length = 0;
    const chat = (await turn(undefined as any, 'what about the garden?')).find((e) => e.type === 'chat').id;
    assert.ok(requests[0].tools.some((t: any) => t.function.name === 'search_chats'));
    assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /no earlier conversation/);

    // "Always allow" covers a rename, never who may read it; and the card says so.
    const asked: any[] = [];
    const change = async (definition: object) => {
      script = (body) => (body.messages.at(-1).role === 'tool' ? { content: 'done' } : call('manage_assistant', { action: 'update', id: made.id, definition }));
      await turn(chat, 'change it', async (ev) => { if (ev.type === 'approval') { asked.push(ev); await json('POST', `/api/chats/${chat}/approve`, { id: ev.id, decision: 'deny' }); } });
      return (await json('GET', `/api/assistants/${made.id}`)).data.def;
    };
    assert.equal((await change({ description: 'Listens' })).description, 'Listens');
    assert.equal(asked.length, 0);
    assert.equal((await change({ searchable: true })).searchable, undefined, 'declined, so unchanged');
    assert.deepEqual(asked.map((e) => e.allowAlways), [false]);

    const job = (await json('POST','/api/automations',{chatId:chat,name:'Actual job',prompt:'sample',cron:'0 7 * * *',timezone:'UTC',enabled:false})).data.automation;
    script = body => body.messages.at(-1).role === 'tool' ? {content:'done'} :
      call('manage_automation',{action:'delete',id:shortRef('automation',job.id),target:'wrong name'});
    const removal = await turn(chat,'remove it',async ev => {
      if (ev.type === 'approval') await json('POST',`/api/chats/${chat}/approve`,{id:ev.id,decision:'deny'});
    });
    const card = removal.find(e => e.type === 'approval');
    assert.deepEqual([card.allowAlways,card.args.id,card.args.target],[false,job.id,'Actual job']);
    assert.ok((await json('GET','/api/automations')).data.automations.some((a: any) => a.id === job.id));

    // The dialog's way back to shared memory: null.
    assert.equal((await json('PATCH', `/api/assistants/${made.id}`, { def: { memory: null } })).data.def.memory, undefined);

    // Its assistant gone, the chat is listed as closed, and is the person's to open.
    await json('DELETE', `/api/assistants/${made.id}`);
    const row = async () => (await json('GET', '/api/chats')).data.chats.find((c: any) => c.id === thread).search_as;
    assert.equal(await row(), 'none');
    assert.equal((await json('PATCH', `/api/chats/${thread}`, { searchable: 'yes' })).status, 400);
    assert.equal((await json('PATCH', `/api/chats/${thread}`, { searchable: true })).data.searchable, true);
    assert.equal(await row(), 'chat');
  } finally {
    await srv.shutdown(); fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
