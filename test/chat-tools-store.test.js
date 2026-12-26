// The page's side of a chat's tool choices (stores/tools.ts): what is on
// screen is what the next turn gets, or the message does not go out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPinia, setActivePinia } from 'pinia';
import { useChatTools } from '../web/src/stores/tools.ts';
import { useSession } from '../web/src/stores/session.ts';

const none = { disabledServers: [], disabledTools: [] };
const reply = (prefs, name = 'home') => ({ builtins: [], servers: [{ name, connected: true, tools: [{ name: `${name}__a`, description: '' }] }], prefs, modelTools: true, offForEveryone: 0 });
const tick = () => new Promise((r) => setTimeout(r, 0));

/** The store with every request held until the test answers it. */
function setup(t) {
  setActivePinia(createPinia());
  useSession().me = { features: ['tools'], models: '*' };
  const calls = [];
  t.mock.method(globalThis, 'fetch', (url, init) => new Promise((resolve, reject) => {
    calls.push({
      url, method: init.method, body: init.body && JSON.parse(init.body),
      ok: (out) => { resolve(new Response(JSON.stringify(out), { status: 200 })); return tick(); },
      fail: (status = 500) => { resolve(new Response('{"error":"disk full"}', { status })); return tick(); },
      drop: () => { reject(new TypeError('Failed to fetch')); return tick(); }
    });
  }));
  const of = (method) => calls.filter((c) => c.method === method);
  return { store: useChatTools(), gets: () => of('GET'), patches: () => of('PATCH') };
}
async function opened(t) {
  const s = setup(t);
  s.store.open('c1');
  await s.gets()[0].ok(reply(none));
  return s;
}

test('a message does not go out over a choice that was not saved, and the next try saves it', async (t) => {
  const { store, patches } = await opened(t);
  store.setServer('home', false);
  const first = store.forSend('c1');
  first.catch(() => {});
  await patches()[0].fail();
  await assert.rejects(first, /Not sent: .*disk full/);
  assert.equal(store.isServerOn('home'), false, 'what was chosen stays on screen');
  assert.match(store.error, /Not saved yet/);

  const again = store.forSend('c1');
  assert.deepEqual(patches()[1].body, { disabledServers: ['home'], disabledTools: [] });
  await patches()[1].ok(reply(patches()[1].body));
  await again;
  assert.equal(store.error, '');
});

test('a save that failed before the message was sent holds it back as well', async (t) => {
  const { store, patches } = await opened(t);
  store.setServer('home', false);
  await patches()[0].drop();
  const send = store.forSend('c1');
  send.catch(() => {});
  await patches()[1].drop();
  await assert.rejects(send, /Not sent/);
});

test('the last of several clicks is what is stored before a message goes', async (t) => {
  const { store, patches } = await opened(t);
  store.setServer('home', false);
  store.setTool('home__a', false);
  let gone = false;
  const send = store.forSend('c1').then(() => { gone = true; });
  await patches()[0].fail();
  assert.equal(gone, false);
  assert.deepEqual(patches()[1].body, { disabledServers: ['home'], disabledTools: ['home__a'] });
  await patches()[1].ok(reply(patches()[1].body));
  await send;
  assert.equal(patches().length, 2);
});

test('a refresh never puts an older choice back on screen', async (t) => {
  const { store, gets, patches } = await opened(t);
  store.setServer('home', false);
  const off = patches()[0].body;
  // Read while the save is on its way, answered before it.
  void store.load();
  await gets()[1].ok(reply(none));
  assert.equal(store.isServerOn('home'), false);
  // Read while the save is on its way, answered after it.
  void store.load();
  await patches()[0].ok(reply(off));
  await gets()[2].ok(reply(none));
  assert.equal(store.isServerOn('home'), false);
  // One read afterwards is the truth.
  void store.load();
  await gets()[3].ok(reply(none));
  assert.equal(store.isServerOn('home'), true);
});

test('another chat never shows the last one’s tools, whether or not its own load', async (t) => {
  const { store, gets } = await opened(t);
  assert.equal(store.on, 1);
  store.open('c2');
  assert.equal(store.report, null);
  assert.equal(store.on, null);
  await gets()[1].fail();
  assert.equal(store.report, null);
  assert.match(store.error, /Could not load/);
});

test('an unsaved choice waits for its own chat', async (t) => {
  const { store, gets, patches } = await opened(t);
  store.setServer('home', false);
  store.open('c2');
  await patches()[0].fail();
  assert.equal(store.error, '');
  assert.equal(store.isServerOn('home'), true);
  await store.forSend('c2');
  store.open('c1');
  assert.equal(store.isServerOn('home'), false, 'still chosen');
  assert.equal(patches().length, 2, 'and tried again');
  await gets().at(-1).ok(reply(none));
  assert.equal(store.isServerOn('home'), false);
});

test('a new chat’s choices go with its first message, and a later one is saved', async (t) => {
  const { store, patches } = setup(t);
  store.open(null);
  store.setServer('home', false);
  const carried = await store.forSend('new');
  assert.deepEqual(carried, { disabledServers: ['home'], disabledTools: [] });
  store.setServer('home', true);
  assert.equal(patches().length, 0);
  store.sent('new', carried);
  assert.deepEqual(patches()[0].body, none);
});
