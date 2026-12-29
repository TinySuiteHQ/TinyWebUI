import * as SETTING from '../../../../shared/settings.ts';

// The values come from shared/settings.ts, which the server validates
// against; a label is required for each (Record<T, string>), so a value added
// there does not compile here until it reads as something.
export const options = <T extends string>(values: readonly T[], labels: Record<T, string>): [string, string][] =>
  values.map((v) => [v, labels[v]]);

export const CACHE_MODES = options(SETTING.CACHE_MODES, {
  auto: 'Automatic', implicit: 'Stable prefix only', explicit: 'Anthropic cache_control', rolling: 'OpenRouter automatic', off: 'Off'
});
export const CACHE_TTLS = options(SETTING.CACHE_TTLS, { '5m': '5 minutes', '1h': '1 hour' });
export const REASONING_REPLAY = options(SETTING.REASONING_REPLAYS, {
  auto: 'Automatic', omit: 'Never', reasoning_content: 'reasoning_content', reasoning_details: 'reasoning_details'
});
