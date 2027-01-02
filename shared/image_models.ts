export const IMAGE_APIS = ['images', 'chat', 'references'] as const;
export const IMAGE_APPROVALS = ['all', 'edits', 'auto'] as const;
export const IMAGE_FORMATS = ['png', 'jpeg', 'webp'] as const;
export const GENERATE_IMAGE = 'generate_image';
export const EDIT_IMAGE = 'edit_image';
export const isImageTool = (name: string) => name === GENERATE_IMAGE || name === EDIT_IMAGE;
export const IMAGE_PATTERNS = {
  size: '^\\d{2,5}x\\d{2,5}$',
  quality: '^[a-zA-Z0-9._-]{1,64}$',
  aspectRatio: '^[1-9][0-9]{0,3}:[1-9][0-9]{0,3}$',
  id: '^(?!inherit$)[A-Za-z0-9_-]{1,64}$'
};
export const MAX_REFERENCES = 8;
// Shared vocabulary for capability lists, defaults, tool arguments and controls.
export const IMAGE_OPTIONS = [
  { key: 'sizes', option: 'size', label: 'Sizes', hint: 'Pixels, for example 1024x1024, 1536x1024' },
  { key: 'aspectRatios', option: 'aspectRatio', label: 'Aspect ratios', hint: 'For example 1:1, 16:9, 3:2' },
  { key: 'resolutions', option: 'resolution', label: 'Resolution tiers', hint: 'For example 1K, 2K, 4K' },
  { key: 'qualities', option: 'quality', label: 'Quality levels', hint: 'Enter the values your endpoint accepts.' },
  { key: 'formats', option: 'format', label: 'Output formats', hint: IMAGE_FORMATS.join(', ') }
] as const;
export type ImageOptionKey = typeof IMAGE_OPTIONS[number]['option'];
export interface ImageOptions extends Partial<Record<ImageOptionKey,string>> {
  transparent?: boolean;
}
export interface ImageModel extends Partial<Record<typeof IMAGE_OPTIONS[number]['key'],string[]>> {
  id: string;
  label?: string;
  connector?: string;
  model: string;
  api: typeof IMAGE_APIS[number];
  enabled?: boolean;
  generate?: boolean;
  maxReferences?: number;
  transparency?: boolean;
  defaults?: ImageOptions;
}
export interface ImageCatalog {
  models: ImageModel[];
  defaultModel?: string;
  approval?: typeof IMAGE_APPROVALS[number];
  /** A chat model that takes pictures is shown each result, in the turn that made it. */
  showResults?: boolean;
}
export interface ImageGenerationConfig extends Partial<ImageCatalog> {
  model?: string;
  connector?: string;
  api?: ImageModel['api'];
  size?: string;
}
export function imageCatalog(g: ImageGenerationConfig = {}): ImageCatalog {
  if (g.models) return { models: g.models, defaultModel: g.defaultModel, approval: g.approval ?? 'edits', ...(g.showResults !== undefined && { showResults: g.showResults }) };
  return g.model ? { defaultModel: 'legacy', approval: 'auto', models: [{
    id: 'legacy', model: g.model, connector: g.connector, api: g.api ?? 'images',
    ...(g.size ? { sizes: [g.size], defaults: { size: g.size } } : {})
  }] } : { models: [], approval: 'edits' };
}
export function imageModel(g: ImageGenerationConfig, id?: string | null): ImageModel | undefined {
  const cat = imageCatalog(g);
  return cat.models.find(m => m.enabled !== false && m.id === (id === undefined ? cat.defaultModel : id));
}
export function optionProblem(m: ImageModel, options: ImageOptions, legacy = false): string | undefined {
  for (const [k,v] of Object.entries(options)) {
    if (k === 'transparent' && typeof v === 'boolean' && (!v || m.transparency)) continue;
    if (typeof v !== 'string') return 'Invalid image option ' + k;
    if (legacy && k === 'size' && /^\d{2,5}x\d{2,5}$/.test(v)) continue;
    const field = IMAGE_OPTIONS.find(f => f.option === k);
    if (field && m[field.key]?.includes(v)) continue;
    return 'Unsupported image option ' + k;
  }
  if (options.size && (options.aspectRatio || options.resolution)) return 'Choose pixel size or a resolution and aspect ratio';
  if (options.transparent && options.format === 'jpeg') return 'JPEG cannot be transparent';
}
export function outputOptions(m: ImageModel, overrides: ImageOptions): ImageOptions {
  const options = { ...m.defaults, ...overrides };
  if (overrides.size) {
    if (!overrides.aspectRatio) delete options.aspectRatio;
    if (!overrides.resolution) delete options.resolution;
  } else if (overrides.aspectRatio || overrides.resolution) delete options.size;
  return options;
}
export interface ImagePreview { model: string; host: string; prompt: string; sources: string[]; options: ImageOptions }
export interface ImageChoice { id: string; label: string }
export function imageChoices(g: ImageGenerationConfig): ImageChoice[] {
  return imageCatalog(g).models.filter(m => m.enabled !== false).map(m => ({ id: m.id, label: m.label || m.id }));
}
