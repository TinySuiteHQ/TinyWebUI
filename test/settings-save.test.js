// Saving settings sends only what this page changed, so another admin's (or
// the config file's) changes to other keys survive; a key both changed is a
// clash the page names before overwriting it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPatch, changedPatch, fromConfig, keyWords, removeModel } from '../web/src/panels/settings/draft.ts';

const base = { systemPrompt: 'Be helpful.', temperature: null, keepTurns: 2, timezone: '' };

test('only the keys this page changed are sent', () => {
  const next = { ...base, keepTurns: 4 };
  const latest = { ...base, timezone: 'Europe/Vienna' }; // someone else, meanwhile
  assert.deepEqual(changedPatch(next, base, latest), { patch: { keepTurns: 4 }, clashes: [] });
});

test('a key changed on both sides, to different values, is a clash', () => {
  const next = { ...base, systemPrompt: 'Be terse.' };
  const latest = { ...base, systemPrompt: 'Be thorough.' };
  assert.deepEqual(changedPatch(next, base, latest), { patch: { systemPrompt: 'Be terse.' }, clashes: ['systemPrompt'] });
  assert.equal(keyWords('systemPrompt'), 'system prompt');
});

test('the same change made twice is no clash', () => {
  const next = { ...base, keepTurns: 4 };
  assert.deepEqual(changedPatch(next, base, next).clashes, []);
});

test('a key the draft leaves out is kept, never cleared', () => {
  const withKey = { ...base, apiKey: 'sk-old' };
  assert.deepEqual(changedPatch(base, withKey, withKey).patch, {});
});

test('lists and objects compare by value', () => {
  const b = { ...base, models: [{ id: 'fast', enabled: true }] };
  assert.deepEqual(changedPatch(structuredClone(b), b, b).patch, {});
  const next = { ...b, models: [{ id: 'fast', enabled: false }] };
  assert.deepEqual(changedPatch(next, b, b).patch, { models: next.models });
});

test('removing a default picks the first enabled replacement of the same kind before save and after reload', () => {
  const models = [{ id: 'old', model: 'vendor/old' }, { id: 'disabled', enabled: false }, { id: 'next' }, { id: 'other' }];
  const draft = fromConfig({ model: 'vendor/old', models, imageGeneration: { defaultModel: 'old', models } });
  removeModel(draft, draft.models[0]);
  assert.equal(draft.form.model, 'next');
  assert.equal(draft.imageGeneration.defaultModel, 'old');
  removeModel(draft, draft.imageGeneration.models[0]);
  assert.equal(draft.imageGeneration.defaultModel, 'next');
  const saved = fromConfig(buildPatch(draft, { admin: true, lockedKeys: new Set() }));
  assert.equal(saved.form.model, 'next');
  assert.equal(saved.imageGeneration.defaultModel, 'next');
  removeModel(saved, saved.models[1]);
  removeModel(saved, saved.imageGeneration.models[1]);
  assert.equal(saved.form.model, 'other');
  assert.equal(saved.imageGeneration.defaultModel, 'other');
  removeModel(saved, saved.models[1]);
  removeModel(saved, saved.imageGeneration.models[1]);
  assert.equal(saved.form.model, '');
  assert.equal(saved.imageGeneration.defaultModel, '');
});

test('removing another model preserves explicit defaults and image Off', () => {
  const models = [{ id: 'old' }, { id: 'first' }, { id: 'chosen' }];
  const d = fromConfig({ model: 'chosen', models, imageGeneration: { defaultModel: 'chosen', models } });
  removeModel(d, d.models[0]);
  removeModel(d, d.imageGeneration.models[0]);
  assert.equal(d.form.model, 'chosen');
  assert.equal(d.imageGeneration.defaultModel, 'chosen');
  d.imageGeneration.defaultModel = '';
  removeModel(d, d.imageGeneration.models[1]);
  assert.equal(d.imageGeneration.defaultModel, '');
});
