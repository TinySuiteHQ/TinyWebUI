// Themes, assistants and automations declared in the config file: the file
// owns them, the database follows it, and nothing but the file changes them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configProblems, publicConfig, DEFAULTS } from '../server/config/config.ts';
import { syncDeclared, themeFileProblems } from '../server/config/declared.ts';
import { manageAutomation } from '../server/automations/automation.ts';
import { buildBackup } from '../server/transfer/backup.ts';
import { Store } from '../server/store/index.ts';

const css = (bg) => `:root[data-theme="custom"] { --bg: ${bg}; }`;
const CHEF = { id: 'chef', name: 'Chef', prompt: 'You cook.' };
const MORNING = { id: 'morning', name: 'Morning', prompt: 'Summarise the news.', cron: '0 8 * * *', timezone: 'Europe/Vienna' };
const problems = (patch) => configProblems({ ...DEFAULTS, authMode: 'local', ...patch }).join('\n');

test('a mistake in a declaration is named by its place', () => {
  assert.equal(problems({ assistants: [CHEF], automations: [MORNING], themes: [{ id: 'dusk', name: 'Dusk', file: 'dusk.css' }] }), '');
  assert.match(problems({ assistants: {} }), /assistants must be an array/);
  assert.match(problems({ assistants: [CHEF, CHEF] }), /assistants\[1\]\.id "chef" is used twice/);
  assert.match(problems({ assistants: [{ ...CHEF, promt: 'x' }] }), /assistants\[0\]: "promt" is not an assistant setting/);
  assert.match(problems({ automations: [{ ...MORNING, cron: 'nope' }] }), /automations\[0\]: invalid cron/);
  assert.match(problems({ automations: [{ ...MORNING, timezone: 'Mars/Base' }] }), /automations\[0\]: invalid IANA timezone/);
  assert.match(problems({ automations: [{ ...MORNING, id: 'Not OK' }] }), /automations\[0\]\.id must be/);
  assert.match(problems({ themes: [{ id: 't-0123abcd', name: 'x', file: 'x.css' }] }), /uploaded theme/);
  assert.match(problems({ themes: [null] }), /themes\[0\] must be an object/);
});

test('an automation says whose it is exactly when there are accounts', () => {
  assert.match(problems({ authMode: 'multiuser', automations: [MORNING] }), /automations\[0\]\.user must say whose/);
  assert.equal(problems({ authMode: 'multiuser', automations: [{ ...MORNING, user: 'a@example.com' }] }), '');
  assert.match(problems({ authMode: 'local', automations: [{ ...MORNING, user: 'a@example.com' }] }), /no meaning without accounts/);
});

test('what is declared is not in the config the page reads: a prompt would reach everyone', () => {
  const pub = publicConfig({ ...DEFAULTS, assistants: [CHEF], automations: [MORNING] });
  for (const key of ['themes', 'assistants', 'automations']) assert.equal(key in pub, false, key);
});

test('a theme file is checked: there, valid, and not under a built-in id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tinywebui-declared-css-'));
  writeFileSync(join(dir, 'ok.css'), css('#111'));
  writeFileSync(join(dir, 'bad.css'), '@import "https://x/y.css";');
  const of = (id, file) => themeFileProblems([{ id, name: 'x', file }], dir).join();
  assert.equal(of('dusk', 'ok.css'), '');
  assert.equal(of('dusk', join(dir, 'ok.css')), '', 'an absolute path too');
  assert.match(of('dusk', 'missing.css'), /themes\[0\]\.file missing\.css: ENOENT/);
  assert.match(of('dusk', 'bad.css'), /@import/);
  assert.match(of('fall-fairy', 'ok.css'), /built-in/);
});

test('the rows follow the file: made once, changed in place, removed with their entry', () => {
  const store = new Store(':memory:');
  const mine = store.assistants.create({ name: 'Mine' }, {}, null);
  const at = (assistants, automations) => syncDeclared(store, { assistants, automations });
  assert.deepEqual(at([CHEF], [MORNING]), { changed: true, waiting: [] });
  assert.deepEqual(at([CHEF], [MORNING]), { changed: false, waiting: [] }, 'nothing is written when it already matches');
  const [first] = store.automations.list(null);
  assert.equal(first.fromConfig, true);
  assert.equal(first.chatTitle, 'Morning', 'it has a chat of its own');

  const modelSettings = { temperature: 0, maxTokens: 800, maxToolRounds: 3, thinking: 'high', cacheMode: 'auto', cacheTtl: '5m', reasoningReplay: 'omit' };
  assert.equal(problems({ assistants: [{ ...CHEF, modelSettings }] }), '');
  at([{ ...CHEF, modelSettings, prompt: 'You bake.' }], [{ ...MORNING, name: 'Dawn', cron: '0 6 * * *' }]);
  const [moved] = store.automations.list(null);
  assert.equal(moved.id, first.id);
  assert.equal(moved.chatId, first.chatId, 'renamed and rescheduled in the same chat');
  assert.equal(moved.name, 'Dawn');
  assert.notEqual(moved.nextRunAt, first.nextRunAt);
  assert.deepEqual(store.assistants.fromConfig()[0].def.modelSettings, modelSettings);
  assert.equal(store.assistants.fromConfig()[0].def.prompt, 'You bake.');

  const thread = store.chats.threadFor(store.assistants.fromConfig()[0].id, 'Chef', null).chat;
  at([], []);
  assert.deepEqual(store.automations.list(null), []);
  assert.ok(store.chats.get(first.chatId, null), 'the results stay');
  assert.ok(store.chats.get(thread.id, null), 'so does the conversation');
  assert.deepEqual(store.assistants.fromConfig(), []);
  assert.ok(store.assistants.byId(mine.id), 'what people made is not touched');
  store.close();
});

test('an automation whose chat was deleted gets a new one', () => {
  const store = new Store(':memory:');
  const cfg = { assistants: [], automations: [MORNING] };
  syncDeclared(store, cfg);
  store.chats.delete(store.automations.list(null)[0].chatId, null);
  assert.deepEqual(store.automations.list(null), []);
  assert.equal(syncDeclared(store, cfg).changed, true);
  assert.equal(store.automations.list(null).length, 1);
  store.close();
});

test('with accounts it waits for its user, belongs to them, and moves without their chat', () => {
  const store = new Store(':memory:');
  const cfg = (user) => ({ assistants: [], automations: [{ ...MORNING, user }] });
  assert.deepEqual(syncDeclared(store, cfg('sub-ann')), { changed: false, waiting: ['morning'] });
  const user = (externalId) => store.users.provision({ externalId, role: 'user', status: 'approved', now: Date.now() }).user;
  const ann = user('sub-ann');
  const bob = user('sub-bob');
  assert.deepEqual(syncDeclared(store, cfg('sub-ann')), { changed: true, waiting: [] });
  const [hers] = store.automations.list(ann.id);
  assert.deepEqual(store.automations.list(bob.id), []);
  syncDeclared(store, cfg('sub-bob'));
  assert.deepEqual(store.automations.list(ann.id), []);
  assert.notEqual(store.automations.list(bob.id)[0].chatId, hers.chatId);
  store.close();
});

test('the model may run one but not change it, and a backup leaves it to the file', async () => {
  const store = new Store(':memory:');
  syncDeclared(store, { assistants: [], automations: [MORNING] });
  const [a] = store.automations.list(null);
  for (const action of ['update', 'delete']) {
    assert.match(await manageAutomation({ action, id: a.id, enabled: false }, { store, chatId: a.chatId }), /set in the config file/);
  }
  assert.equal(store.automations.list(null)[0].enabled, true);
  const backup = buildBackup(store, [store.chats.byId(a.chatId)], { userId: null, app: 'test', parts: { folders: true, automations: true, preferences: null } });
  assert.deepEqual(backup.automations, []);
  store.close();
});

test('a running server serves what the file declares, refuses to change it, and follows an edit', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tinywebui-declared-'));
  const configFile = join(dir, 'tinywebui.config.json');
  const write = (cfg) => writeFileSync(configFile, JSON.stringify({ authMode: 'local', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', ...cfg }));
  writeFileSync(join(dir, 'mcp.json'), '{ "mcpServers": {} }\n');
  writeFileSync(join(dir, 'dusk.css'), css('#111'));
  write({ theme: 'dusk', themes: [{ id: 'dusk', name: 'Dusk', file: 'dusk.css' }], assistants: [CHEF], automations: [MORNING] });
  const { start } = await import('../server/server.ts');
  const srv = await start({ port: 0, host: '127.0.0.1', configFile, dbPath: join(dir, 'd.db'), watch: false });
  t.after(() => srv.shutdown());
  const call = async (path, method = 'GET', body) => {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* CSS */ }
    return { status: res.status, text, data };
  };

  const themes = (await call('/api/themes')).data;
  assert.equal(themes.default, 'dusk');
  assert.deepEqual(themes.custom, [{ id: 'dusk', name: 'Dusk', shared: true, fromConfig: true }]);
  assert.equal((await call('/api/themes/dusk.css')).text, css('#111'));
  writeFileSync(join(dir, 'dusk.css'), css('#222'));
  assert.equal((await call('/api/themes/dusk.css')).text, css('#222'), 'an edited file needs no reload');
  assert.equal((await call('/api/themes/dusk', 'DELETE')).status, 409);

  const chef = (await call('/api/assistants')).data.assistants.find((a) => a.name === 'Chef');
  assert.deepEqual([chef.shared, chef.builtin, chef.fromConfig, chef.editable, chef.deletable], [true, false, true, false, false]);
  assert.equal((await call(`/api/assistants/${chef.id}`, 'PATCH', { def: { name: 'X' } })).status, 409);
  assert.equal((await call(`/api/assistants/${chef.id}`, 'DELETE')).status, 409);

  const [morning] = (await call('/api/automations')).data.automations;
  assert.equal(morning.fromConfig, true);
  assert.equal((await call(`/api/automations/${morning.id}`, 'PATCH', { enabled: false })).status, 409);
  assert.equal((await call(`/api/automations/${morning.id}`, 'DELETE')).status, 409);

  // A save from the page rewrites the file; what is declared in it stays.
  assert.equal((await call('/api/config', 'POST', { temperature: 0.5 })).status, 200);
  assert.equal((await call('/api/config', 'POST', { automations: [] })).status, 409, 'file only');
  assert.equal(await srv.reload('test'), true);
  assert.equal((await call('/api/automations')).data.automations.length, 1);

  write({ themes: [{ id: 'gone', name: 'Gone', file: 'gone.css' }] });
  assert.equal(await srv.reload('test'), false, 'a missing CSS file is refused whole');
  assert.equal((await call('/api/automations')).data.automations.length, 1);
  write({ assistants: [{ ...CHEF, name: 'Baker' }] });
  assert.equal(await srv.reload('test'), true);
  assert.ok((await call('/api/assistants')).data.assistants.some((a) => a.id === chef.id && a.name === 'Baker'));
  assert.deepEqual((await call('/api/automations')).data.automations, []);
  assert.deepEqual((await call('/api/themes')).data.custom, []);
});
