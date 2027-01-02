import test from 'node:test';
import assert from 'node:assert/strict';
import { configSchema } from '../server/cli.ts';
import { configProblems, DEFAULTS, WRITABLE } from '../server/config/config.ts';
import { checkDefinition, mergeDefinition } from '../server/assistant/definition.ts';
import { ensureThread, checkInOf, resolveAssistant } from '../server/assistant/assistant.ts';
import { Store } from '../server/store/index.ts';
import { TINY_ID } from '../shared/assistant.ts';
import { buildPatch, fromConfig } from '../web/src/panels/settings/draft.ts';
import { trustedServer } from './trusted-helpers.js';

const defaults = {
  imageModel: null,
  modelSettings: { temperature: 0.3, maxTokens: 512, thinking: 'high' },
  tools: ['create_file'], approval: 'ask-all', memory: 'none',
  checkIn: { time: '14:20', prompt: 'Review drafts' }
};
const cfg = { ...DEFAULTS, authMode: 'local', assistantDefaults: defaults, assistantCheckIn: '13:25' };

test('workspace defaults share assistant field schemas and round-trip through the editor', () => {
  const schema = configSchema().properties;
  assert.ok(WRITABLE.has('assistantDefaults'));
  assert.deepEqual(Object.keys(schema.assistantDefaults.properties).sort(), Object.keys(defaults).sort());
  for (const [k,v] of Object.entries(schema.assistantDefaults.properties)) assert.deepEqual(v, schema.assistants.items.properties[k]);
  assert.deepEqual(configProblems(cfg), []);
  const draft = fromConfig(cfg);
  const patch = buildPatch(draft, { admin: true, lockedKeys: new Set() });
  assert.deepEqual(patch.assistantDefaults, defaults);
  assert.ok(!('assistantDefaults' in buildPatch(draft, { admin: true, lockedKeys: new Set(['assistantDefaults']) })));
  for (const bad of [null, [], { searchable: true }, { tools: [1] }, { approval: 'sometimes' }, { memory: 'bad' },
    { checkIn: { time: '26:00' } }, { modelSettings: { maxTokens: 0 } }]) {
    assert.match(configProblems({ ...cfg, assistantDefaults: bad }).join(), /assistantDefaults/);
  }
});

test('missing fields inherit, explicit all and off survive, and existing schedules stay put', () => {
  const store = new Store(':memory:');
  try {
    const a = store.assistants.create({ name: 'Editor', modelSettings: { temperature: 0 } }, {}, null);
    const resolved = resolveAssistant(a, cfg);
    assert.deepEqual(resolved.modelSettings, { ...defaults.modelSettings, temperature: 0 });
    assert.deepEqual([resolved.tools, resolved.memory, resolved.approval], [defaults.tools, 'none', 'ask-all']);
    assert.equal(checkInOf(a, cfg).cron, '20 14 * * *');
    assert.equal(checkInOf(store.assistants.byId(TINY_ID), cfg).cron, '25 13 * * *');
    const custom = { ...a, def: { ...a.def, tools: null, checkIn: null, memory: 'shared', approval: 'workspace' } };
    const own = resolveAssistant(custom, cfg);
    assert.deepEqual([own.tools, own.memory, own.approval, checkInOf(custom, cfg)], [null, 'shared', 'workspace', null]);
    const reset = checkDefinition({ tools: 'inherit', checkIn: 'inherit', memory: null, approval: null }, { partial: true });
    assert.deepEqual(reset.problems, []);
    assert.deepEqual(mergeDefinition(custom.def, reset.def), a.def);
    ensureThread(store, a, null, { automations: true, timezone: 'UTC', cfg });
    ensureThread(store, a, null, { automations: true, timezone: 'UTC', cfg: {} });
    assert.deepEqual(store.automations.list(null).map(row => row.cron), ['20 14 * * *']);
  } finally { store.close(); }
});

test('editor defaults use permitted catalog labels, thinking levels and enforced role values', async () => {
  const { srv, as } = await trustedServer({
    model: 'writer', assistantModel: 'writer', assistantDefaults: defaults,
    assistantReplyPass: false, assistantPrompt: 'Private persona',
    models: [{ id: 'writer', label: 'Writer', model: 'private-id', thinking: { choices: ['low','high'] } },
      { id: 'other', model: 'hidden-model' }],
    access: { roles: { user: { features: ['chat','model-picker'], models: ['writer'], settings: { maxTokens: 120 } } } }
  });
  try {
    const { data } = await as({ id: 'user' })('/api/assistants/editor/defaults?id=tiny');
    assert.deepEqual(data.catalog.map(m => m.id), ['writer']);
    assert.equal(data.inherited.name, 'Writer');
    assert.deepEqual(data.inherited.enforced, ['maxTokens']);
    assert.equal(data.inherited.values.maxTokens, 120);
    assert.equal(data.inherited.values.thinking, 'high');
    assert.equal(data.replies.replyPass, false);
    assert.doesNotMatch(JSON.stringify(data), /private-id|hidden-model|Private persona/);
  } finally { await srv.shutdown(); }
});
