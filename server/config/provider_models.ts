import type { ProviderModel } from '../../shared/api.ts';
import { MAX_REFERENCES } from '../../shared/image_models.ts';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// Only pass recognised settings to the picker. Missing metadata leaves the
// operator's choices alone. The presence of routerDetails selects OpenRouter's
// JSON reference format, even when its optional limits lookup failed.
export function providerModels(rows: unknown[], images: boolean, routerDetails?: unknown[]): ProviderModel[] {
  const details = new Map(routerDetails?.map(record).map(row => [row.id, row]));
  const models = new Map<string, ProviderModel>();
  for (const row of rows.map(record)) {
    const name = typeof row.name === 'string' ? row.name.trim() : null;
    const id = typeof row.id === 'string' ? row.id.trim() : name;
    if (!id) continue;
    const model: ProviderModel = { id, name: name === id ? null : name };
    if (images) {
      const info = record(row.architecture ?? row);
      const outputs = info.output_modalities;
      if (!Array.isArray(outputs) || !outputs.includes('image')) continue;
      const image: NonNullable<ProviderModel['image']> = {};
      const paths = Array.isArray(row.endpoints) ? row.endpoints.filter(p => typeof p === 'string') : [];
      const chat = paths.some(p => p.endsWith('/chat/completions'));
      const pictures = paths.some(p => /\/images(\/generations)?$/.test(p));
      if (chat && (outputs.includes('text') || !pictures)) image.api = 'chat';
      else if (pictures) image.api = routerDetails || paths.includes('/api/v1/images') ? 'references' : 'images';
      else if (paths.length && paths.every(p => p.endsWith('/batches'))) continue;

      const inputs = info.input_modalities;
      const params = record(details.get(id)?.supported_parameters ?? row.supported_parameters);
      const { min, max } = record(params.input_references);
      if (typeof max === 'number' && Number.isInteger(max) && max >= 0) {
        image.maxReferences = Math.min(max, MAX_REFERENCES);
        image.generate = max === 0 || !(typeof min === 'number' && min > 0);
      } else if (Array.isArray(inputs) && (inputs.includes('text') || inputs.includes('image'))) {
        image.generate = inputs.includes('text');
        image.maxReferences = inputs.includes('image') ? 1 : 0;
      }
      if (Object.keys(image).length) model.image = image;
    }
    models.set(id, model);
  }
  return [...models.values()].sort((a,b) => a.id.localeCompare(b.id));
}
