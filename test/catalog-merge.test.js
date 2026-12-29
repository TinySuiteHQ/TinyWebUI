// Server-side Discover merge: automatic discovery must make the same catalog
// changes as a click in the Models page, especially keeping hand-added models.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeCatalogModels } from '../server/config/catalog_merge.ts';

const model = (over) => ({ id: 'm', model: 'm', connector: 'c', ...over });

test('server discovery adds new models, updates endpoint facts, and prunes only Discover-owned ones', () => {
  const models = [
    model({ id: 'stale', model: 'stale', discovered: true }),
    model({ id: 'manual', model: 'vendor/manual', label: 'Manual', discovered: false }),
    model({ id: 'legacy-stale', model: 'legacy/stale', label: 'legacy/stale' }),
    model({ id: 'keep', model: 'keep', discovered: true, contextWindow: 8192, maxTokens: null }),
    model({ id: 'legacy-found', model: 'legacy/found', label: 'legacy/found' }),
    model({ id: 'fast', model: 'vendor/large', label: 'Fast' }),
    model({ id: 'qwen', model: 'qwen', label: 'qwen' }),
    model({ id: 'hand-generated', model: 'hand/generated', label: 'hand/generated', discovered: false }),
    model({ id: 'other', model: 'other', connector: 'd', discovered: true })
  ];
  const found = [
    { id: 'keep', contextWindow: 16384, maxOutputTokens: 2048 },
    { id: 'legacy/found', label: 'legacy/found' },
    { id: 'vendor/large', label: 'vendor/large' },
    { id: 'new/model', label: 'New model', contextWindow: 32768, maxOutputTokens: 4096 }
  ];

  const out = mergeCatalogModels(models, 'stale', 'c', found);
  assert.deepEqual(out.models.map((m) => m.id), [
    'manual', 'keep', 'legacy-found', 'fast', 'qwen', 'hand-generated', 'other', 'new-model'
  ]);
  assert.equal(out.added, 1);
  assert.equal(out.updated, 2);
  assert.equal(out.removed, 2);
  assert.equal(out.changed, true);
  assert.equal(out.model, 'manual', 'removed default falls back to the first remaining entry');
  assert.equal(out.models.find((m) => m.id === 'manual').discovered, false);
  assert.equal(out.models.find((m) => m.id === 'keep').contextWindow, 16384);
  assert.equal(out.models.find((m) => m.id === 'keep').maxTokens, 2048);
  assert.equal(out.models.find((m) => m.id === 'legacy-found').discovered, true);
  assert.equal(out.models.find((m) => m.id === 'fast').label, 'Fast');
  assert.equal(out.models.find((m) => m.id === 'qwen').discovered, undefined);
  assert.equal(out.models.find((m) => m.id === 'hand-generated').discovered, false);
  assert.equal(out.models.find((m) => m.id === 'other').discovered, true);
  assert.equal(out.models.find((m) => m.id === 'new-model').discovered, true);
  assert.equal(out.models.find((m) => m.id === 'new-model').model, 'new/model');
});

test('server discovery with an empty listing removes Discover entries but keeps humans', () => {
  const models = [
    model({ id: 'auto', model: 'auto', discovered: true }),
    model({ id: 'legacy-old', model: 'legacy/old', label: 'legacy/old' }),
    model({ id: 'manual', model: 'vendor/manual', label: 'Manual', discovered: false }),
    model({ id: 'fast', model: 'vendor/large', label: 'Fast' })
  ];
  const out = mergeCatalogModels(models, 'auto', 'c', []);
  assert.deepEqual(out.models.map((m) => m.id), ['manual', 'fast']);
  assert.equal(out.removed, 2);
  assert.equal(out.model, 'manual');
});

test('server discovery reports an unchanged catalog without proposing a save', () => {
  const models = [model({ id: 'manual', model: 'vendor/manual', discovered: false })];
  const out = mergeCatalogModels(models, 'manual', 'c', []);
  assert.equal(out.changed, false);
  assert.equal(out.added, 0);
  assert.equal(out.updated, 0);
  assert.equal(out.removed, 0);
  assert.equal(out.model, 'manual');
});
