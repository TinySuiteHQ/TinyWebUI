/**
 * What Tiny (the assistant chat's character) is doing, from the turn being
 * drawn: the header's bunny acts it out and its status line says it. Pure,
 * like the rest of model/: the same turn always gives the same mood.
 */
import type { Turn } from './turn_model.ts';
import { isBrowserStep } from './browser_view.ts';

export type TinyMood = 'idle' | 'thinking' | 'browsing' | 'working' | 'writing' | 'waiting' | 'happy';

export const MOOD_STATUS: Record<TinyMood, string> = {
  idle: 'online',
  thinking: 'thinking…',
  browsing: 'looking around the web…',
  working: 'on it…',
  writing: 'typing…',
  waiting: 'waiting for you',
  happy: 'online'
};

/** The mood while `turn` runs (busy), or idle. Happy is the page's: a moment after a reply lands. */
export function moodOf(turn: Turn | null, busy: boolean): TinyMood {
  if (!busy || !turn || turn.done) return 'idle';
  if (turn.pending.length) return 'waiting';
  const running = turn.activity.filter((e) => e.kind === 'tool' && e.state === 'running');
  if (running.some((e) => e.kind === 'tool' && isBrowserStep(e))) return 'browsing';
  if (running.length) return 'working';
  const last = turn.activity.at(-1);
  if (last?.kind === 'reasoning' && last.endedAt == null) return 'thinking';
  if (turn.answer.trim()) return 'writing';
  return 'thinking';
}
