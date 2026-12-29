import * as SETTING from '../../../../shared/settings.ts';

// The values come from shared/settings.ts, which the server validates
// against; a label is required for each (Record<T, string>), so a value added
// there does not compile here until it reads as something.
export const options = <T extends string>(values: readonly T[], labels: Record<T, string>): [string, string][] =>
  values.map((v) => [v, labels[v]]);

export const CACHE_MODES = options(SETTING.MODEL_SELECTS.cacheMode.enum, {
  auto: 'Automatic', implicit: 'Stable prefix only', explicit: 'Anthropic cache_control', rolling: 'OpenRouter automatic', off: 'Off'
});
export const CACHE_TTLS = options(SETTING.MODEL_SELECTS.cacheTtl.enum, { '5m': '5 minutes', '1h': '1 hour' });
export const REASONING_REPLAY = options(SETTING.MODEL_SELECTS.reasoningReplay.enum, {
  auto: 'Automatic', omit: 'Never', reasoning_content: 'reasoning_content', reasoning_details: 'reasoning_details'
});

// Both editors render these controls, including the JSON validator's bounds.
const numeric = {
  temperature: { section: 'Sampling', label: 'Temperature', note: 'Lower values give more consistent answers.' },
  maxTokens: { section: 'Sampling', label: 'Max output tokens', note: 'Applies to each model request.' },
  maxToolRounds: { section: 'Tools', label: 'Tool round limit', note: 'Maximum rounds of tool use per reply.' }
} satisfies Record<keyof typeof SETTING.MODEL_NUMBERS, { section: string, label: string, note: string }>;
const selects = {
  cacheMode: { section: 'Caching', label: 'Cache style', options: CACHE_MODES },
  cacheTtl: { section: 'Caching', label: 'Prompt cache lifetime', options: CACHE_TTLS },
  reasoningReplay: { section: 'Advanced', label: 'Replay past reasoning', options: REASONING_REPLAY }
} satisfies Record<keyof typeof SETTING.MODEL_SELECTS, { section: string, label: string, options: [string, string][] }>;

export const MODEL_NUMBER_FIELDS = (Object.keys(numeric) as (keyof typeof numeric)[]).map(key => {
  const { minimum, maximum, type } = SETTING.MODEL_NUMBERS[key];
  return { key, ...numeric[key], type: 'number' as const, attrs: { min: minimum, max: maximum, step: type === 'integer' ? 1 : 'any' } };
});
export const MODEL_SELECT_FIELDS = (Object.keys(selects) as (keyof typeof selects)[]).map(key =>
  ({ key, ...selects[key], type: 'select' as const }));
