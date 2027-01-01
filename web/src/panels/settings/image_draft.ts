import { IMAGE_FORMATS, IMAGE_OPTIONS, IMAGE_PATTERNS, MAX_REFERENCES, optionProblem, type ImageModel } from '../../../../shared/image_models.ts';
import type { Draft } from './draft.ts';

export function imageEndpoint(d: Draft, id?: string): string {
  return (id ? d.connectors.find(c => c.id.trim() === id)?.baseUrl : d.form.baseUrl)?.trim() ?? '';
}

// Before a model is picked: every image model OpenRouter lists takes its Images
// API, while only the ones that also write text take chat completions.
export function suggestedApi(url: string): ImageModel['api'] {
  try { return new URL(url).hostname === 'openrouter.ai' ? 'references' : 'images'; }
  catch { return 'images'; }
}

export function imageIssue(d: Draft) {
  const models = d.imageGeneration.models ?? [];
  for (const [i, m] of models.entries()) {
    const issue = (field: string, message: string) => ({ index: i, field: field + i, message });
    if (!m.model.trim()) return issue('imModel', 'Enter the provider model ID or choose one from the connection.');
    if (m.connector && !d.connectors.some(c => c.id.trim() === m.connector)) return issue('imConn', 'Choose an available connection.');
    if (!new RegExp(IMAGE_PATTERNS.id).test(m.id)) return issue('imId', 'Use 1–64 letters, digits, hyphens or underscores. “inherit” is reserved.');
    if (models.some((other,j) => i !== j && other.id === m.id)) return issue('imId', 'Choose a unique image model ID.');
    const n = m.maxReferences ?? 0;
    if (!Number.isInteger(n) || n < 0 || n > MAX_REFERENCES || (!n && m.generate === false))
      return issue('imRefs', 'Choose between 1 and ' + MAX_REFERENCES + ' source images for editing.');
    for (const { key, option, label, hint } of IMAGE_OPTIONS) {
      const values = m[key] ?? [];
      if (m.api === 'images' && values.length && (option === 'aspectRatio' || option === 'resolution'))
        return issue(key, 'Clear ' + label.toLowerCase() + ' or choose a request format that supports them.');
      if (values.some(v => option === 'format' ? !IMAGE_FORMATS.some(f => f === v)
        : !new RegExp(IMAGE_PATTERNS[option === 'resolution' ? 'quality' : option]).test(v)))
        return issue(key, 'Check ' + label.toLowerCase() + '. ' + hint);
    }
    const problem = optionProblem(m, m.defaults ?? {});
    if (problem) return issue(m.defaults?.transparent ? 'imClear' : 'size', problem);
  }
}
