// Many assistants: the definition and its checks, how one resolves for a
// run, the store and the schema-20 migration, the manage_assistant tool and
// the CLI, then a whole round through the HTTP server: made, listed, talked
// to with only its tools and its approval rule, its own memory identity,
// renamed, exported, carried by a backup, and deleted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

import { effectiveConfig } from '../server/config/models.ts';
import { DEFAULTS } from '../server/config/config.ts';
import { Store } from '../server/store/index.ts';
import { checkDefinition, fromFile, toFile, accessProblems } from '../server/assistant/definition.ts';
import { resolveAssistant, toolAllowed, approvalPolicy, personaPrompt, checkInOf, ensureThread, syncCheckIn } from '../server/assistant/assistant.ts';
import { callManageAssistant } from '../server/assistant/assistant_tool.ts';
import { personaPrincipal } from '../server/mcp.ts';
import { DEFAULT_ASSISTANT_PROMPT, TINY_ID } from '../shared/assistant.ts';
import { runCli } from '../server/cli.ts';
import { startMcpHttpServer } from './mcp-http-fixture.js';

test('assistant model overrides are bounded, portable and subordinate to role settings', () => {
  const modelSettings = { temperature: 0, maxTokens: 512, maxToolRounds: 4, thinking: 'high', cacheMode: 'explicit', cacheTtl: '1h', reasoningReplay: 'omit' } as const;
  const def = { name: 'Writer', modelSettings };
  assert.deepEqual(fromFile(toFile(def)), { def, problems: [] });
  for (const [key, value] of Object.entries({ temperature: 3, maxTokens: 1.5, maxToolRounds: 51, thinking: 'huge', cacheMode: 'x', cacheTtl: 5, reasoningReplay: 'all', extraBody: {}, baseUrl: 'x' })) {
    assert.ok(checkDefinition({ name: 'Bad', modelSettings: { [key]: value } }).problems.some(p => p.includes('modelSettings.' + key)));
  }
  const cfg = { ...DEFAULTS, models: [{ id: 'm', model: 'm', temperature: 0.9 }] };
  const applied = effectiveConfig(cfg, 'm', { maxTokens: 128 }, modelSettings);
  assert.deepEqual([applied.temperature, applied.maxTokens, applied.maxToolRounds, applied.cacheMode, applied.cacheTtl, applied.reasoningReplay],
    [0, 128, 4, 'explicit', '1h', 'omit']);
  assert.equal(effectiveConfig(cfg, 'm').temperature, 0.9);
});

test('a definition is checked field by field, and a typo is named', () => {
  assert.deepEqual(checkDefinition({ name: '  Chef  ', avatar: { kind: 'emoji', emoji: '🍳', color: 'amber' }, tools: ['web', 'web'], memory: 'own' }), {
    def: { name: 'Chef', avatar: { kind: 'emoji', emoji: '🍳', color: 'amber' }, tools: ['web'], memory: 'own' }, problems: []
  });
  const bad = checkDefinition({
    nam: 'x', avatar: { kind: 'image', image: 'javascript:alert(1)' }, approval: 'sometimes', tools: 'all',
    checkIn: { time: '9am' }, replyPass: 'yes'
  }).problems.join('\n');
  for (const p of ['"nam" is not an assistant setting', 'name is required', 'avatar.image must be a data: URL', 'approval must be one of',
    'tools must be a list', 'checkIn.time must be a time', 'replyPass must be true, false, or null']) assert.ok(bad.includes(p), p);
  assert.match(checkDefinition({ name: 'x', avatar: { kind: 'emoji', emoji: '<b>' } }).problems.join(), /one emoji/);
  // A colour of one's own is a plain hex colour, since it goes into a style.
  assert.equal(checkDefinition({ name: 'x', avatar: { kind: 'tiny', color: '#FF00AA' } }).def.avatar!.color, '#ff00aa');
  for (const color of ['#fff', 'red', '#ff00aa;x', 'url(#ff00aa)', 7]) assert.match(checkDefinition({ name: 'x', avatar: { kind: 'tiny', color } }).problems.join(), /avatar\.color/, String(color));
  assert.deepEqual(checkDefinition({ prompt: 'p' }, { partial: true }), { def: { prompt: 'p' }, problems: [] }, 'a patch needs no name');
  assert.deepEqual(checkDefinition({ checkIn: null, tools: null }, { partial: true }).def, { checkIn: null, tools: null });

  // A file round-trips, and says what it is.
  const def = { name: 'Chef', prompt: 'You cook.' };
  assert.deepEqual(fromFile(JSON.parse(JSON.stringify(toFile(def)))), { def, problems: [] });
  assert.match(fromFile({ format: 'tinywebui-backup', name: 'x' }).problems.join(), /not an assistant file/);
  assert.match(fromFile({ format: 'tinywebui.assistant', version: 2, name: 'x' }).problems.join(), /newer/);
});

test('who may set what: an enabled model their role allows, and never-ask only with settings', () => {
  const cfg = {
    authMode: 'multiuser', models: [{ id: 'big', model: 'big', enabled: true }, { id: 'small', model: 'small', enabled: true }, { id: 'off', model: 'off', enabled: false }],
    access: { roles: { user: { features: ['chat'], models: ['small'] } } }
  };
  const check = (def: object, o: Partial<Parameters<typeof accessProblems>[1]> = {}) =>
    accessProblems(def, { cfg: cfg as any, role: 'user', canShare: false, shared: false, ...o });
  assert.deepEqual(check({ model: 'small' }), []);
  assert.match(check({ model: 'big' }).join(), /not one your role may use/);
  assert.deepEqual(check({ model: 'big' }, { shared: true }), [], 'a shared one is the workspace\'s choice');
  assert.match(check({ model: 'off' }).join(), /not an enabled model/);
  assert.match(check({ approval: 'never' }).join(), /needs permission/);
  assert.deepEqual(check({ approval: 'never' }, { canShare: true }), []);
});

test('an assistant resolves against the workspace defaults; Tiny keeps its own persona', () => {
  const store = new Store(':memory:');
  const tiny = store.assistants.byId(TINY_ID)!;
  assert.equal(tiny.def.name, 'Tiny');
  assert.equal(personaPrompt(tiny, {}), DEFAULT_ASSISTANT_PROMPT);
  assert.equal(personaPrompt(tiny, { assistantPrompt: 'Pirate.' }), 'Pirate.');
  const r = resolveAssistant(tiny, { assistantModel: 'm1', assistantReplyPass: false });
  assert.deepEqual([r.model, r.approval, r.memory, r.replyPass, r.plain, r.tools], ['m1', 'workspace', 'shared', false, true, null]);

  const chef = store.assistants.create({ name: 'Chef', prompt: 'You cook Italian.', model: 'm2', approval: 'ask-all', replyPass: true, noEmDashes: false }, {}, null);
  const c = resolveAssistant(chef, { assistantModel: 'm1', assistantReplyPass: false });
  assert.deepEqual([c.model, c.approval, c.replyPass, c.plain], ['m2', 'ask-all', true, false], 'its own settings win');
  assert.match(c.prompt, /You are Chef/);
  assert.match(c.prompt, /Who you are:\nYou cook Italian\./);
  assert.equal(resolveAssistant(store.assistants.create({ name: 'Plain' }, {}, null), {}).approval, 'workspace', 'a new one follows the workspace');

  assert.equal(checkInOf(tiny, {})?.cron, '0 9 * * *', 'Tiny checks in at the workspace time');
  assert.equal(checkInOf(tiny, { assistantCheckIn: '' }), null);
  assert.equal(checkInOf(chef, {}), null, 'another assistant only when it asks for one');
  const news = store.assistants.create({ name: 'News', checkIn: { time: '07:30', prompt: 'rust releases' } }, {}, null);
  const daily = checkInOf(news, {})!;
  assert.equal(daily.cron, '30 7 * * *');
  assert.match(daily.prompt, /from News/);
  assert.match(daily.prompt, /What to look for: rust releases/);
});

test('an assistant is offered only the tools it names; the harness\'s own always stay', () => {
  const serverOf = (n: string) => (n.includes('__') ? n.split('__')[0]! : null);
  assert.equal(toolAllowed(null, 'web__search', serverOf), true);
  assert.equal(toolAllowed(['web'], 'web__search', serverOf), true, 'a server names all its tools');
  assert.equal(toolAllowed(['mail__read'], 'mail__send', serverOf), false);
  assert.equal(toolAllowed(['mail__read'], 'mail__read', serverOf), true);
  assert.equal(toolAllowed([], 'search_chats', serverOf), false);
  assert.equal(toolAllowed([], 'ask_user', serverOf), true);
  assert.equal(toolAllowed([], 'expand_context', serverOf), true);
});

test('approval presets decide over the workspace, and leave the built-ins to the harness', () => {
  const hub = { isLocal: (n: string) => !n.includes('__'), isReadOnly: (n: string) => n.endsWith('read') };
  assert.equal(approvalPolicy('workspace', hub, 'own')('mail__send', {}), null);
  const writes = approvalPolicy('ask-writes', hub, 'shared')!;
  assert.deepEqual([writes('mail__read', {}), writes('mail__send', {}), writes('manage_mcp', {})], ['auto', 'ask', null]);
  const all = approvalPolicy('ask-all', hub, 'shared')!;
  assert.deepEqual([all('mail__read', {}), all('manage_tasks', {})], ['ask', null]);
  const never = approvalPolicy('never', hub, 'shared')!;
  assert.deepEqual([never('mail__send', {}), never('manage_mcp', {})], ['auto', null], 'manage_mcp still asks: the harness decides');
});

test('the retired "browse" preset, saved or in a file, follows the workspace', () => {
  const store = new Store(':memory:');
  const old = store.assistants.create({ name: 'Old', approval: 'browse' as never }, {}, null);
  assert.equal(old.def.approval, 'workspace');
  assert.equal(resolveAssistant(old, {}).approval, 'workspace');
  assert.deepEqual(checkDefinition({ name: 'Old', approval: 'browse' }), { def: { name: 'Old', approval: 'workspace' }, problems: [] });
});

test('one thread per person per assistant; a rename follows into it; a delete leaves it as a chat', () => {
  const store = new Store(':memory:');
  const chef = store.assistants.create({ name: 'Chef', checkIn: { time: '08:00' } }, {}, null);
  const a = ensureThread(store, chef, null, { automations: true, timezone: 'UTC' });
  assert.equal(ensureThread(store, chef, null, { automations: true }).id, a.id);
  const tiny = ensureThread(store, store.assistants.byId(TINY_ID)!, null, { automations: false });
  assert.notEqual(tiny.id, a.id, 'Tiny and Chef each have their own');
  assert.deepEqual([...store.chats.threads(null).keys()].sort(), [TINY_ID, chef.id].sort());
  assert.equal(store.chats.list(50, null).length, 0, 'threads stay out of the chat list');
  assert.equal(store.automations.list(null).length, 1, 'Chef asked for a check-in');

  // A check-in edit moves the editor's own.
  const moved = store.assistants.update(chef.id, { ...chef.def, checkIn: { time: '18:15' } })!;
  syncCheckIn(store, moved, null, { automations: true });
  assert.equal(store.automations.list(null)[0].cron, '15 18 * * *');
  syncCheckIn(store, store.assistants.update(chef.id, { ...moved.def, checkIn: null })!, null, { automations: true });
  assert.equal(store.automations.list(null).length, 0, 'none: removed');

  store.assistants.update(chef.id, { name: 'Chef Luigi' });
  assert.equal(store.chats.byId(a.id)!.title, 'Chef Luigi');
  store.messages.add(a.id, { role: 'user', content: 'pasta?' });
  store.messages.add(a.id, { role: 'assistant', content: 'NOTHING_TODAY' });
  assert.equal(store.messages.lastSaid(a.id)!.content, 'pasta?', 'a quiet check-in is not a message');

  // The person's own automation in the thread outlives the assistant; its check-in does not.
  syncCheckIn(store, store.assistants.update(chef.id, { name: 'Chef Luigi', checkIn: { time: '08:00' } })!, null, { automations: true });
  store.automations.create({ name: 'Mine', prompt: 'x', cron: '0 7 * * *', timezone: 'UTC', nextRunAt: Date.now(), chatId: a.id }, null);
  assert.equal(store.automations.list(null).length, 2);

  assert.equal(store.assistants.delete(TINY_ID), false, 'the built-in stays');
  assert.equal(store.chats.byId(tiny.id)!.kind, 'assistant', 'and so does its thread');
  assert.equal(store.assistants.delete(chef.id), true);
  assert.deepEqual(store.automations.list(null).map((x) => x.name), ['Mine']);
  const kept = store.chats.byId(a.id)!;
  assert.deepEqual([kept.kind, kept.assistant_id, kept.title], [null, null, 'Chef Luigi']);
  assert.deepEqual(store.chats.list(50, null).map((c) => c.id), [a.id], 'it is an ordinary chat now');
});

test('who sees which: their own and the shared ones', () => {
  const store = new Store(':memory:');
  store.assistants.create({ name: 'Mine' }, {}, 'u1');
  store.assistants.create({ name: 'Theirs' }, {}, 'u2');
  store.assistants.create({ name: 'Team' }, { shared: true }, 'u2');
  assert.deepEqual(store.assistants.visible('u1').map((a) => a.def.name), ['Tiny', 'Mine', 'Team']);
  assert.equal(store.assistants.get(store.assistants.visible('u2')[1]!.id, 'u1'), null, 'another person\'s is not found');
});

test('a schema-20 database: its Tiny chat becomes Tiny\'s thread', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tinywebui-assistants-mig-'));
  const file = join(dir, 'old.db');
  try {
    new Store(file).close();
    const db = new DatabaseSync(file);
    // Back to how schema 20 left it: no assistants, one assistant chat per person.
    db.exec('DROP INDEX chats_one_thread; DROP TABLE assistants; ALTER TABLE chats DROP COLUMN assistant_id; PRAGMA user_version = 20');
    db.exec("CREATE UNIQUE INDEX chats_one_assistant ON chats(coalesce(user_id, ''), kind) WHERE kind IS NOT NULL");
    db.exec("INSERT INTO chats (id, title, created_at, updated_at, kind) VALUES ('old', 'Tiny', 1, 1, 'assistant')");
    db.close();
    const store = new Store(file);
    assert.equal(store.chats.findThread(TINY_ID, null)!.id, 'old');
    assert.ok(store.assistants.byId(TINY_ID));
    store.assistants.create({ name: 'Second' }, {}, null);
    assert.ok(store.chats.threadFor(store.assistants.visible(null)[1]!.id, 'Second', null).created, 'a second assistant gets a thread too');
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('manage_assistant makes, changes and deletes only the person\'s own', async () => {
  const store = new Store(':memory:');
  const running = new Set<string>();
  let rearmed = 0;
  const deps = {
    store, cfg: () => ({ authMode: 'local' }), roleOf: () => null, userId: null,
    isRunning: (id: string) => running.has(id), automations: () => true, rearm: () => { rearmed++; },
    ownMemory: async () => [], forgetMemory: async () => {}
  };
  const made = await callManageAssistant({ action: 'create', definition: { name: 'Coach', prompt: 'You coach running.', tools: ['web'] } }, deps);
  assert.match(made, /^Created Coach \(id /);
  const id = /id ([\w-]+)/.exec(made)![1]!;
  assert.match(await callManageAssistant({ action: 'list' }, deps), /Coach \(id [\w-]+, yours\); tools: web; memory: shared/);
  assert.equal(await callManageAssistant({ action: 'update', id, definition: { memory: 'own', tools: null } }, deps), 'Updated Coach.');
  assert.deepEqual([store.assistants.byId(id)!.def.memory, store.assistants.byId(id)!.def.tools], ['own', null]);
  assert.match(await callManageAssistant({ action: 'update', id: TINY_ID, definition: { name: 'x' } }, deps), /shared with the workspace/);
  assert.match(await callManageAssistant({ action: 'create', definition: { name: 'x', approval: 'never' } }, deps), /needs permission/);
  assert.match(await callManageAssistant({ action: 'create', definition: {} }, deps), /name is required/);

  // A check-in changed by the model moves the thread's automation, as one changed on the page does.
  const thread = ensureThread(store, store.assistants.byId(id)!, null, { automations: true, timezone: 'UTC' });
  assert.equal(await callManageAssistant({ action: 'update', id, definition: { checkIn: { time: '07:30' } } }, deps), 'Updated Coach.');
  assert.equal(store.automations.list(null).find((a) => a.chatId === thread.id)?.cron, '30 7 * * *');
  assert.equal(rearmed, 1, 'and the scheduler looks again');

  // Not while it is writing a reply.
  running.add(thread.id);
  assert.match(await callManageAssistant({ action: 'delete', id }, deps), /writing a reply/);
  running.clear();
  assert.match(await callManageAssistant({ action: 'delete', id }, deps), /^Deleted Coach/);
  assert.equal(store.automations.list(null).length, 0, 'its check-in went with it');
});

test('the CLI lists, creates from a file, exports and deletes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tinywebui-assistants-cli-'));
  const lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string) => { lines.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try {
    const opts = { configFile: join(dir, 'tinywebui.config.json'), dbPath: join(dir, 'chats.db'), config: { authMode: 'local' } } as any;
    const file = join(dir, 'chef.assistant.json');
    writeFileSync(file, JSON.stringify({ format: 'tinywebui.assistant', version: 1, name: 'Chef', prompt: 'You cook.' }));
    assert.equal(await runCli('assistants', ['create', file], opts), 0);
    const { id } = JSON.parse(lines.pop()!);
    assert.equal(await runCli('assistants', ['export', id], opts), 0);
    assert.deepEqual(JSON.parse(lines.pop()!), { format: 'tinywebui.assistant', version: 1, name: 'Chef', prompt: 'You cook.' });
    assert.equal(await runCli('assistants', ['list'], opts), 0);
    assert.deepEqual(JSON.parse(lines.pop()!).map((a: any) => a.name), ['Tiny', 'Chef']);
    assert.equal(await runCli('assistants', ['delete', TINY_ID], opts), 1, 'the built-in stays');
    assert.equal(await runCli('assistants', ['delete', id], opts), 0);
  } finally {
    process.stdout.write = write;
    rmSync(dir, { recursive: true, force: true });
  }
});

function provider() {
  const requests: any[] = [];
  let script: ((body: any) => any) = () => ({ content: 'ok' });
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      if (req.url!.endsWith('/models')) { res.writeHead(404); return res.end(); }
      const body = JSON.parse(raw);
      requests.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: script(body) }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  return { srv, requests, setScript: (f: (body: any) => any) => { script = f; } };
}
const call = (id: string, name: string, args: unknown) => ({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const lastIsTool = (body: any) => body.messages.at(-1).role === 'tool';

test('end to end: a custom assistant, its tools, approval and own memory; listed, renamed, exported, backed up, deleted', async () => {
  // A per-person server (memory) that answers with the identity each call came as, and an ordinary one.
  const mem = await startMcpHttpServer({ header: 'x-user' });
  const web = await startMcpHttpServer({
    setup(server, { calls }) {
      server.registerTool('fetch_page', { description: 'Fetch a page.', inputSchema: { url: z.string() } }, async ({ url }) => {
        calls.push({ tool: 'fetch_page' });
        return { content: [{ type: 'text', text: `page ${url}` }] };
      });
    }
  });
  const fake = provider();
  const port = await new Promise<number>((r) => fake.srv.listen(0, '127.0.0.1', () => r((fake.srv.address() as any).port)));
  const dir = mkdtempSync(join(tmpdir(), 'tinywebui-assistants-'));
  const { start } = await import('../server/server.ts');
  const srv = await start({
    port: 0, host: '127.0.0.1', configFile: false, dbPath: join(dir, 'chats.db'),
    mcpServers: { mem: { url: mem.url, identity: { header: 'X-User' } }, web: { url: web.url } },
    config: { authMode: 'local', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', autoTitle: false, toolApproval: 'off',
      models: [{ id: 'm', model: 'm', temperature: 0.7, thinking: { choices: ['provider', 'high'], send: 'effort' } }] }
  });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => null), headers: res.headers };
  };
  async function turn(chatId: string, message: string, onEvent?: (ev: any) => Promise<void>) {
    const res = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatId, message }) });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const events: any[] = [];
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 2);
        if (!line.startsWith('data:')) continue;
        const ev = JSON.parse(line.slice(5));
        events.push(ev);
        await onEvent?.(ev);
      }
    }
    return events;
  }

  try {
    // What may be handed out: tools by server, and which servers keep data per person.
    const tools = (await json('GET', '/api/assistants/tools')).data;
    assert.deepEqual(tools.servers.map((s: any) => [s.name, s.ownMemory]), [['mem', true], ['web', false]]);
    assert.ok(tools.builtins.some((b: any) => b.name === 'manage_assistant'));
    assert.ok(!tools.builtins.some((b: any) => b.name === 'ask_user'), 'the harness\'s own are not a choice');

    assert.equal((await json('POST', '/api/assistants', { def: { name: 'x', bogus: 1 } })).status, 400);
    const made = await json('POST', '/api/assistants', { def: {
      name: 'Scout', description: 'Finds things', prompt: 'You are terse.', avatar: { kind: 'emoji', emoji: '🔭', color: 'teal' },
      modelSettings: { temperature: 0, maxTokens: 777, thinking: 'high' },
      tools: ['web', 'mem'], approval: 'ask-all', memory: 'own', replyPass: false
    } });
    assert.equal(made.status, 201);
    const id = made.data.id;
    assert.deepEqual([made.data.editable, made.data.deletable, made.data.chatId], [true, true, null]);

    const thread = (await json('POST', `/api/assistants/${id}/thread`, { timezone: 'UTC' })).data;
    assert.ok(thread.chatId);
    assert.equal((await json('POST', `/api/assistants/${id}/thread`, {})).data.chatId, thread.chatId, 'opening again finds the same thread');

    // Only its tools; every call asks (ask-all), even with approvals off elsewhere; memory as its own identity.
    fake.setScript((body) => {
      const tools = body.messages.filter((m: any) => m.role === 'tool').length;
      if (tools === 0) return call('c1', 'web__fetch_page', { url: 'https://x' });
      if (tools === 1) return call('c2', 'mem__whoami', {});
      return { content: 'Got it.' };
    });
    fake.requests.length = 0;
    const asked: string[] = [];
    const events = await turn(thread.chatId, 'look it up', async (ev) => {
      if (ev.type === 'approval') { asked.push(ev.name); await json('POST', `/api/chats/${thread.chatId}/approve`, { id: ev.id, decision: 'allow' }); }
    });
    assert.deepEqual(asked, ['web__fetch_page', 'mem__whoami']);
    assert.deepEqual(fake.requests.map(r => [r.temperature, r.max_tokens, r.reasoning_effort]), fake.requests.map(() => [0, 777, 'high']));
    const offered = fake.requests[0].tools.map((t: any) => t.function.name);
    assert.ok(offered.includes('web__fetch_page') && offered.includes('mem__whoami'));
    for (const name of ['react', 'search_chats', 'manage_automation']) assert.ok(!offered.includes(name), `${name} is not one of its tools`);
    assert.ok(offered.includes('ask_user'), 'the harness keeps its own');
    assert.match(fake.requests[0].messages[0].content, /You are Scout/);
    assert.match(fake.requests[0].messages[0].content, /You are terse\./);
    assert.equal(events.find((e) => e.type === 'tool_result' && e.id === 'c2').result, `identity=${personaPrincipal('local', id)}`, 'its own memory');

    // Tiny, on the same server, reaches the memory as the person.
    const tiny = (await json('POST', '/api/assistants/tiny/thread', {})).data;
    fake.setScript((body) => (lastIsTool(body) ? { content: 'Hi.' } : call('c3', 'mem__whoami', {})));
    fake.requests.length = 0;
    const tinyEvents = await turn(tiny.chatId, 'who am I to you?');
    assert.equal(fake.requests[0].temperature, 0.7);
    assert.equal(fake.requests[0].reasoning_effort, undefined);
    assert.equal(tinyEvents.find((e) => e.type === 'tool_result' && e.id === 'c3').result, 'identity=local', 'shared memory is the person\'s');

    // The list: a messenger's, newest first, with a preview.
    const list = (await json('GET', '/api/assistants')).data.assistants;
    assert.deepEqual(list.map((a: any) => a.name), ['Tiny', 'Scout']);
    const scout = list.find((a: any) => a.id === id);
    assert.deepEqual([scout.last.text, scout.last.from, scout.avatar.emoji], ['Got it.', 'assistant', '🔭']);

    // Renamed: the thread follows. A null puts a setting back to the default.
    const patched = await json('PATCH', `/api/assistants/${id}`, { def: { name: 'Scout II', replyPass: null } });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.def.replyPass, undefined);
    assert.equal((await json('GET', `/api/chats/${thread.chatId}`)).data.title, 'Scout II');
    assert.equal((await json('PATCH', '/api/assistants/tiny', { def: { approval: 'never' } })).status, 200, 'settings may set never');

    // Exported as a file; a backup carries it and its thread.
    const file = await json('GET', `/api/assistants/${id}/export`);
    assert.match(file.headers.get('content-disposition')!, /scout-ii\.assistant\.json/);
    assert.equal(file.data.format, 'tinywebui.assistant');
    assert.deepEqual(fromFile(file.data).problems, []);
    assert.deepEqual(file.data.modelSettings, made.data.def.modelSettings);
    const reset = await json('PATCH', `/api/assistants/${id}`, { def: { modelSettings: null } });
    assert.equal(reset.data.def.modelSettings, undefined);
    const backup = await (await fetch(`${base}/api/export`)).json();
    assert.deepEqual(backup.assistants.map((a: any) => a.def.name), ['Scout II'], 'only the person\'s own');
    assert.equal(backup.chats.find((c: any) => c.id === thread.chatId).assistantId, id);

    // Deleted: gone from the list, its thread an ordinary chat; the built-in cannot go.
    assert.equal((await json('DELETE', '/api/assistants/tiny')).status, 400);
    assert.equal((await json('DELETE', `/api/assistants/${id}`)).status, 200);
    assert.deepEqual((await json('GET', '/api/assistants')).data.assistants.map((a: any) => a.name), ['Tiny']);
    assert.ok((await json('GET', '/api/chats')).data.chats.some((c: any) => c.id === thread.chatId));

    // Importing the backup elsewhere brings the assistant back, with its thread.
    const dir2 = mkdtempSync(join(tmpdir(), 'tinywebui-assistants-import-'));
    const store2 = new Store(join(dir2, 'c.db'));
    try {
      const { importBackup } = await import('../server/transfer/backup.ts');
      const result = importBackup(store2, backup, { userId: null, folders: true, automations: true, instructions: false, themeAllowed: null });
      assert.equal(result.assistants, 1);
      const back = store2.assistants.visible(null).find((a) => a.def.name === 'Scout II')!;
      assert.equal(store2.chats.findThread(back.id, null)!.id, thread.chatId);
      assert.equal(store2.chats.findThread(TINY_ID, null)!.id, tiny.chatId, 'Tiny\'s thread goes back to Tiny');
    } finally { store2.close(); rmSync(dir2, { recursive: true, force: true }); }
  } finally {
    await srv.shutdown(); fake.srv.close(); await mem.close(); await web.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
