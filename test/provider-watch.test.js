// Provider heartbeat and automatic discovery: startup/reconnect discovery,
// human models never pruned, and connection checks that only list models.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderWatch } from '../server/config/provider_watch.ts';

const local = { id: 'local', label: 'Local models', baseUrl: 'http://127.0.0.1:1234/v1' };
const online = (models) => ({ supported: true, models, reachable: true, status: 200 });

function fixture(models, reply) {
  let cfg = {
    baseUrl: '', apiKey: '', model: models[0]?.id || '',
    models,
    connectors: [local]
  };
  let current = reply;
  let discoverCalls = 0;
  const saves = [];
  const watch = new ProviderWatch({
    config: () => cfg,
    save: (patch) => {
      saves.push(patch);
      cfg = { ...cfg, ...patch };
    },
    writable: () => true,
    discover: async () => { discoverCalls++; return current; },
    intervalMs: 60_000
  });
  return {
    watch,
    saves,
    get cfg() { return cfg; },
    get discoverCalls() { return discoverCalls; },
    setReply(next) { current = next; }
  };
}

test('a startup heartbeat discovers models, fills endpoint facts, and keeps hand-added entries', async () => {
  const f = fixture([
    { id: 'auto', model: 'auto', connector: 'local', discovered: true },
    { id: 'manual', model: 'vendor/manual', label: 'Manual', connector: 'local', discovered: false }
  ], online([
    { id: 'auto', contextWindow: 8192, maxOutputTokens: 2048 },
    { id: 'new/model', label: 'New model', contextWindow: 4096 }
  ]));

  assert.equal(f.watch.status().providers['connector:local'].state, 'checking');
  await f.watch.tick();

  assert.equal(f.saves.length, 1);
  assert.deepEqual(f.cfg.models.map((m) => m.id), ['auto', 'manual', 'new-model']);
  assert.equal(f.cfg.models.find((m) => m.id === 'auto').contextWindow, 8192);
  assert.equal(f.cfg.models.find((m) => m.id === 'auto').maxTokens, 2048);
  assert.equal(f.cfg.models.find((m) => m.id === 'manual').discovered, false);
  assert.equal(f.cfg.models.find((m) => m.id === 'new-model').discovered, true);
  assert.equal(f.cfg.models.find((m) => m.id === 'new-model').model, 'new/model');
  const health = f.watch.status().providers['connector:local'];
  assert.equal(health.state, 'online');
  assert.equal(health.discoverable, true);
  assert.equal(health.models, 2);
  assert.equal(typeof health.checkedAt, 'number');
  assert.equal(f.watch.status().catalogRevision, 1);
});

test('a steady online heartbeat does not rewrite an unchanged catalog', async () => {
  const f = fixture([], online([{ id: 'qwen', contextWindow: 8192 }]));
  await f.watch.tick();
  assert.equal(f.saves.length, 1);
  await f.watch.tick();
  assert.equal(f.saves.length, 1, 'the second identical heartbeat should only check health');
  assert.equal(f.discoverCalls, 2);
  assert.equal(f.watch.status().catalogRevision, 1);
});

test('a reconnect re-runs discovery for the endpoint, and an offline check keeps the last catalog', async () => {
  const f = fixture([], online([{ id: 'qwen', contextWindow: 8192 }]));
  await f.watch.tick();
  assert.equal(f.saves.length, 1);

  f.setReply({ supported: false, models: [], error: 'fetch failed', reachable: false });
  await f.watch.tick();
  assert.equal(f.watch.status().providers['connector:local'].state, 'offline');
  assert.match(f.watch.status().providers['connector:local'].error, /fetch failed/);
  assert.equal(f.saves.length, 1);

  // The provider is back with the same listing, but the saved window was
  // changed by hand while it was away: reconnecting must apply it again.
  f.cfg.models[0].contextWindow = 1;
  f.setReply(online([{ id: 'qwen', contextWindow: 8192 }]));
  await f.watch.tick();
  assert.equal(f.saves.length, 2);
  assert.equal(f.cfg.models[0].contextWindow, 8192);
  assert.equal(f.watch.status().providers['connector:local'].state, 'online');
  assert.equal(f.watch.status().catalogRevision, 2);
});

test('an endpoint that answers without a model list stays online but is not discoverable', async () => {
  const f = fixture([], { supported: false, models: [], error: '404 from http://127.0.0.1:1234/v1/models', reachable: true, status: 404 });
  await f.watch.tick();
  const health = f.watch.status().providers['connector:local'];
  assert.equal(health.state, 'online');
  assert.equal(health.discoverable, false);
  assert.match(health.error, /404/);
  assert.equal(f.saves.length, 0);
});

test('a rejected key is offline and does not try to merge models', async () => {
  const f = fixture([], { supported: false, models: [], error: '401: the endpoint rejected the key', reachable: true, status: 401 });
  await f.watch.tick();
  const health = f.watch.status().providers['connector:local'];
  assert.equal(health.state, 'offline');
  assert.match(health.error, /rejected the key/);
  assert.equal(f.saves.length, 0);
});

test('a locked catalog still reports health but does not auto-save discovery', async () => {
  let cfg = { baseUrl: '', apiKey: '', model: '', models: [], connectors: [local] };
  let saves = 0;
  const watch = new ProviderWatch({
    config: () => cfg,
    save: () => { saves++; },
    writable: () => false,
    discover: async () => online([{ id: 'qwen' }]),
    intervalMs: 60_000
  });
  await watch.tick();
  assert.equal(saves, 0);
  assert.equal(watch.status().providers['connector:local'].state, 'online');
  assert.deepEqual(cfg.models, []);
});

test('a disconnected server is offline and returns online automatically on its next heartbeat', async () => {
  const f = fixture([], { supported: false, models: [], error: 'connect ECONNREFUSED', reachable: false });
  await f.watch.tick();
  assert.equal(f.watch.status().providers['connector:local'].state, 'offline');
  f.setReply(online([{ id: 'qwen' }]));
  await f.watch.tick();
  assert.equal(f.watch.status().providers['connector:local'].state, 'online');
  assert.equal(f.saves.length, 1);
});
