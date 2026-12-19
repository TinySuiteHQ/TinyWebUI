/**
 * Times as a messenger shows them: a clock time under each message, and a
 * day over each day's messages ("Today", "Yesterday", a weekday within the
 * last week, then a date). In the browser's own locale and timezone.
 */

const CLOCK = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const WEEKDAY = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
const THIS_YEAR = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const OTHER_YEAR = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const FULL = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' });

/** 14:32, or 2:32 PM: the time a message was sent. */
export const clock = (at: number) => CLOCK.format(at);
/** The whole date and time, for a hover title. */
export const full = (at: number) => FULL.format(at);

/** The calendar day a time falls on, as a key two times can be compared by. */
export function dayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** Whole calendar days from `at` to `now` (0 today, 1 yesterday), across DST changes. */
function daysAgo(at: number, now: number): number {
  const a = new Date(at); const b = new Date(now);
  const start = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.round((start(b) - start(a)) / 86_400_000);
}

/** What a day divider says for the day `at` falls on. */
export function dayLabel(at: number, now = Date.now()): string {
  const ago = daysAgo(at, now);
  if (ago <= 0) return 'Today';
  if (ago === 1) return 'Yesterday';
  if (ago < 7) return WEEKDAY.format(at);
  return new Date(at).getFullYear() === new Date(now).getFullYear() ? THIS_YEAR.format(at) : OTHER_YEAR.format(at);
}
