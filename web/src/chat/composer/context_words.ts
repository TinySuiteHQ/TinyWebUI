/**
 * A token count as the context meter writes it: whole under a thousand, then
 * thousands to two places (65.54K) and, past a hundred thousand, one (128.0K
 * reads as 128K), then millions.
 */
export function tokenCount(n: number): string {
  if (!(n >= 1000)) return String(Math.max(0, Math.round(n || 0)));
  const trim = (s: string) => s.replace(/\.0+$/, '');
  if (n < 100_000) return `${(n / 1000).toFixed(2)}K`;
  if (n < 1_000_000) return `${trim((n / 1000).toFixed(1))}K`;
  return `${trim((n / 1_000_000).toFixed(2))}M`;
}
