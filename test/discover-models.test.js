// Discover updates an endpoint's listing and prunes only entries it added;
// a hand-added model stays even after the endpoint stops offering it.
import test from 'node:test';
import assert from 'node:assert/strict';

import { mergeDiscovered } from '../web/src/panels/models/discover.ts';
import { buildPatch, fromConfig } from '../web/src/panels/settings/draft.ts';
import { configProblems, DEFAULTS } from '../server/config/config.ts';

const model = (over = {}) => ({
  key: over.id, id: over.id, label: over.label ?? over.id, description: '',
  model: over.model ?? over.id, connector: 'prov', enabled: true, images: true, tools: true,
  contextWindow: '', overrides: { maxTokens: '' }, ...over
});

test('discover adds new models and prunes stale Discover entries, but not hand-added ones', () => {
  const draft = {
    form: { model: 'stale' },
    connectors: [],
    models: [
      model({ id: 'manual', model: 'manual/provider', label: 'My manual', discovered: false }),
      model({ id: 'stale', model: 'stale/provider', discovered: true }),
      model({ id: 'keep', model: 'keep/provider', discovered: true }),
      model({ id: 'legacy-stale', model: 'legacy/stale', label: 'legacy/stale' }),
      model({ id: 'legacy-found', model: 'legacy/found', label: 'legacy/found' }),
      model({ id: 'fast', model: 'vendor/large', label: 'Fast' }),
      model({ id: 'qwen', model: 'qwen', label: 'qwen' }),
      model({ id: 'hand-generated', model: 'hand/generated', label: 'hand/generated', discovered: false }),
      model({ id: 'other', model: 'other/model', label: 'other/model', connector: 'other', discovered: true })
    ]
  };
  const out = mergeDiscovered(draft, { connector: 'prov', id: 'prov', baseUrl: '', apiKey: '' }, [
    { id: 'keep/provider', label: 'keep/provider', contextWindow: 4096, maxOutputTokens: 1024 },
    { id: 'legacy/found', label: 'legacy/found' },
    { id: 'new/model', label: 'new/model', contextWindow: 8192 }
  ]);

  assert.deepEqual({ added: out.added, updated: out.updated, removed: out.removed }, { added: 1, updated: 2, removed: 2 });
  assert.equal(out.message, 'Models: 1 added · 2 updated · 2 removed');
  assert.deepEqual(draft.models.map((m) => m.id), [
    'manual', 'keep', 'legacy-found', 'fast', 'qwen', 'hand-generated', 'other', 'new-model'
  ]);
  const byId = Object.fromEntries(draft.models.map((m) => [m.id, m]));
  assert.equal(byId.manual.discovered, false, 'a hand-added model is never knocked out by a listing');
  assert.equal(byId.keep.discovered, true);
  assert.equal(byId['legacy-found'].discovered, true, 'an old Discover entry found again is marked');
  assert.equal(byId['hand-generated'].discovered, false);
  assert.equal(byId.other.discovered, true, 'another connector is untouched');
  assert.equal(byId['new-model'].discovered, true);
  assert.equal(byId['new-model'].label, 'new/model');
  assert.equal(byId.keep.contextWindow, '4096');
  assert.equal(byId.keep.overrides.maxTokens, '1024');
  assert.equal(draft.form.model, 'manual', 'the removed default moves to the first remaining model');
});

test('an endpoint that now lists nothing removes its stale Discover entries but keeps humans', () => {
  const draft = {
    form: { model: 'auto' },
    connectors: [],
    models: [
      model({ id: 'auto', model: 'auto/model', discovered: true }),
      model({ id: 'manual', model: 'manual/model', label: 'Manual', discovered: false })
    ]
  };
  const out = mergeDiscovered(draft, { connector: 'prov', id: 'prov', baseUrl: '', apiKey: '' }, []);
  assert.equal(out.ok, true);
  assert.equal(out.removed, 1);
  assert.deepEqual(draft.models.map((m) => m.id), ['manual']);
  assert.equal(draft.form.model, 'manual');
});

test('discovered is a boolean the config accepts and the draft round-trips', () => {
  const base = { ...DEFAULTS, authMode: 'local', model: 'm' };
  assert.deepEqual(configProblems({ ...base, models: [{ id: 'm', discovered: true }] }), []);
  assert.match(configProblems({ ...base, models: [{ id: 'm', discovered: 'yes' }] }).join(), /models\[0\]\.discovered must be true or false/);

  const draft = fromConfig({
    ...DEFAULTS,
    model: 'auto',
    models: [
      { id: 'auto', model: 'vendor/auto', discovered: true },
      { id: 'manual', model: 'vendor/manual', discovered: false }
    ]
  });
  const patch = buildPatch(draft, { admin: true, lockedKeys: new Set() });
  assert.equal(patch.models.find((m) => m.id === 'auto').discovered, true);
  assert.equal(patch.models.find((m) => m.id === 'manual').discovered, false);
});
