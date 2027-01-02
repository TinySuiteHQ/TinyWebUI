import test from 'node:test';
import assert from 'node:assert/strict';
import { configSchema } from '../server/cli.ts';
import { DEFAULTS, configProblems } from '../server/config/config.ts';
import { effectiveConfig, MODEL_OVERRIDES, thinkingFor } from '../server/config/models.ts';
import { assistantToolDef } from '../server/assistant/assistant_tool.ts';
import { fromFile, toFile } from '../server/assistant/definition.ts';
import { MODEL_NUMBER_FIELDS, MODEL_SELECT_FIELDS } from '../web/src/chat/composer/model_options.ts';
import { fromConfig, buildPatch, OVERRIDES, SECTIONS } from '../web/src/panels/settings/draft.ts';

const schema = configSchema().properties;
const fields = schema.assistants.items.properties;
const overrides = fields.modelSettings.properties;
const common = [...MODEL_NUMBER_FIELDS, ...MODEL_SELECT_FIELDS];
const sorted = values => [...values].sort();
const keys = object => sorted(Object.keys(object));

test('the assistant file, config and management tool cover the same definition fields', () => {
  // A new field needs a real non-default example so silently dropping it fails here.
  const def = {
    name: 'Editor', description: 'Short edits', avatar: { kind: 'emoji', emoji: '📝' },
    prompt: 'Edit for clarity.', model: 'writer', imageModel: 'studio',
    modelSettings: { temperature: 0, maxTokens: 512, maxToolRounds: 2, thinking: 'low', cacheMode: 'explicit', cacheTtl: '1h', reasoningReplay: 'omit' },
    tools: ['create_file'], approval: 'ask-all', memory: 'none',
    chatSearch: { chats: false, assistants: true }, searchable: true,
    replyPass: false, noEmDashes: false, screenshots: false, checkIn: { time: '10:30', prompt: 'Review drafts' }
  };
  const declared = { id: 'editor', ...toFile(def) };
  assert.deepEqual(keys(declared), keys(fields));
  assert.deepEqual(keys(def.modelSettings), keys(overrides));
  assert.deepEqual(fromFile(JSON.parse(JSON.stringify(toFile(def)))), { def, problems: [] });
  assert.deepEqual(configProblems({ ...DEFAULTS, authMode: 'local', assistants: [declared] }), []);
  const tool = assistantToolDef().function.parameters.properties.definition.properties;
  assert.deepEqual(keys(tool), keys(def));
  assert.deepEqual(tool.modelSettings.properties, overrides);
});

test('both model editors and the runtime agree on overrides and the workspace-only exceptions', () => {
  // Prompts are additive for assistants. Raw provider fields belong to the workspace.
  const workspaceOnly = ['systemPrompt', 'extraBody'];
  const sharedKeys = common.map(f => f.key);
  assert.deepEqual(sorted([...sharedKeys, 'thinking']), keys(overrides));
  assert.deepEqual(sorted([...sharedKeys, ...workspaceOnly]), sorted(MODEL_OVERRIDES));
  assert.deepEqual(sorted(OVERRIDES.map(f => f.key)), sorted(MODEL_OVERRIDES));
  for (const spec of OVERRIDES) {
    assert.ok(SECTIONS.includes(spec.section), spec.key);
    assert.ok(Object.hasOwn(schema.models.items.properties, spec.key), spec.key);
  }
  const draft = fromConfig({ ...DEFAULTS, models: [{ id: 'writer', model: 'writer' }] });
  for (const { key } of common) {
    const rule = overrides[key];
    draft.models[0].overrides[key] = String(rule.enum?.at(-1) ?? rule.minimum);
  }
  const patch = buildPatch(draft, { admin: true, lockedKeys: new Set() });
  for (const key of Object.keys(patch)) assert.ok(Object.hasOwn(schema, key), key);
  for (const { key } of common) assert.equal(String(patch.models[0][key]), draft.models[0].overrides[key], key);
});

test('every selectable value survives JSON validation and reaches the effective model', () => {
  const cfg = { ...DEFAULTS, models: [{ id: 'writer', model: 'writer', thinking: { choices: overrides.thinking.enum } }] };
  for (const spec of common) {
    const { key } = spec;
    const rule = overrides[key];
    const values = spec.type === 'select' ? spec.options.map(([value]) => value) : [spec.attrs.min, spec.attrs.max];
    assert.deepEqual(values, rule.enum ?? [rule.minimum, rule.maximum], key);
    for (const value of values) {
      const def = { name: 'Writer', modelSettings: { [key]: value } };
      const checked = fromFile(JSON.parse(JSON.stringify(toFile(def))));
      assert.deepEqual(checked, { def, problems: [] });
      assert.equal(effectiveConfig(cfg, 'writer', {}, checked.def.modelSettings)[key], value, key);
    }
  }
  for (const thinking of overrides.thinking.enum) {
    const checked = fromFile({ name: 'Writer', modelSettings: { thinking } });
    assert.deepEqual(checked.problems, []);
    assert.equal(thinkingFor(cfg, 'writer', checked.def.modelSettings.thinking)?.level ?? 'provider', thinking);
  }
});
