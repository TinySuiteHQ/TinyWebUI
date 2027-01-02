import { IMAGE_PATTERNS, IMAGE_APIS, IMAGE_APPROVALS, IMAGE_FORMATS, IMAGE_OPTIONS, MAX_REFERENCES, optionProblem, type ImageModel, type ImageOptions } from '../../shared/image_models.ts';

const size = { type: 'string', pattern: IMAGE_PATTERNS.size };
const text = { type: 'string' };
const flag = { type: 'boolean' };
const quality = { type: 'string', pattern: IMAGE_PATTERNS.quality };
const format = { enum: IMAGE_FORMATS };
const list = (items: object) => ({ type: 'array', uniqueItems: true, items });
const aspectRatio = { type: 'string', pattern: IMAGE_PATTERNS.aspectRatio };
const resolution = quality;
const options = { size, aspectRatio, resolution, quality, format, transparent: flag } satisfies Record<keyof ImageOptions, object>;
const fields = {
  id: { type: 'string', pattern: IMAGE_PATTERNS.id }, model: { type: 'string', minLength: 1 },
  label: text, connector: text, api: { enum: IMAGE_APIS }, enabled: flag, generate: flag, transparency: flag,
  maxReferences: { type: 'integer', minimum: 0, maximum: MAX_REFERENCES },
  sizes: list(size), aspectRatios: list(aspectRatio), resolutions: list(resolution), formats: list(format), qualities: list(quality),
  defaults: { type: 'object', additionalProperties: false, properties: options }
} satisfies Record<keyof ImageModel, object>;
const catalog = {
  models: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id','model','api'], properties: fields } },
  defaultModel: text, approval: { enum: IMAGE_APPROVALS }, showResults: flag
};
export const IMAGE_SCHEMA = {
  type: 'object', 'x-change': 'editable (UI writes it back here)',
  oneOf: [
    { additionalProperties: false, properties: { model: text, connector: text, api: fields.api, size: text } },
    { additionalProperties: false, required: ['models'], properties: catalog }
  ]
};
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export function catalogProblems(g: Record<string, unknown>, connectors: {id: string}[]): string[] {
  const errors: string[] = [];
  const fail = (why: string) => errors.push('imageGeneration.' + why);
  for (const key of Object.keys(g)) if (!Object.hasOwn(catalog, key)) fail(key + ' cannot be mixed with a catalog');
  if (g.approval !== undefined && !IMAGE_APPROVALS.some(a => a === g.approval)) fail('approval is invalid');
  if (g.showResults !== undefined && typeof g.showResults !== 'boolean') fail('showResults must be true or false');
  if (!Array.isArray(g.models)) return [...errors, 'imageGeneration.models must be an array'];
  const ids = new Set<string>();
  for (const [i,m] of g.models.entries()) {
    const bad = (key: string) => fail('models[' + i + '].' + key + ' is invalid');
    if (!object(m)) { bad('entry'); continue; }
    const before = errors.length;
    for (const k of Object.keys(m)) if (!Object.hasOwn(fields,k)) bad(k);
    if (typeof m.id !== 'string' || !new RegExp(fields.id.pattern).test(m.id) || ids.has(m.id)) bad('id');
    else ids.add(m.id);
    if (typeof m.model !== 'string' || !m.model.trim()) bad('model');
    if (!IMAGE_APIS.some(a => a === m.api)) bad('api');
    if (m.label !== undefined && typeof m.label !== 'string') bad('label');
    if (m.connector !== undefined && m.connector !== '' && !connectors.some(c => c?.id === m.connector)) bad('connector');
    for (const k of ['enabled','generate','transparency']) if (m[k] !== undefined && typeof m[k] !== 'boolean') bad(k);
    const n = m.maxReferences === undefined ? 0 : m.maxReferences;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_REFERENCES || (!n && m.generate === false)) bad('maxReferences');
    for (const {key:k, option} of IMAGE_OPTIONS) {
      if (m.api === 'images' && (k === 'aspectRatios' || k === 'resolutions') && Array.isArray(m[k]) && m[k].length) bad(k);
      const rule = options[option];
      const vs = m[k];
      if (vs !== undefined && (!Array.isArray(vs) || new Set(vs).size !== vs.length || vs.some(v => typeof v !== 'string' ||
        ('enum' in rule ? !rule.enum.some(f => f === v) : !new RegExp(rule.pattern).test(v))))) bad(k);
    }
    if (errors.length === before && m.defaults !== undefined &&
        (!object(m.defaults) || optionProblem(m as unknown as ImageModel, m.defaults))) bad('defaults');
  }
  if (g.defaultModel !== undefined && (typeof g.defaultModel !== 'string' || (g.defaultModel && !ids.has(g.defaultModel)))) fail('defaultModel must name a catalog entry');
  return errors;
}
