/**
 * The sites a reply drew on, read from TinySearch's own results in the turn's
 * tool steps: the pages it read (scrape_urls, the browser) and what its
 * searches turned up. Only TinySearch's result shapes are read, so another
 * server's tool of the same name adds nothing. Pure: no Vue, no DOM.
 */
import type { Turn } from './turn_model.ts';
import { browserView } from './browser_view.ts';
import { searchHits } from './tinysearch_results.ts';

export type Source = { url: string, title: string, host: string };
export type Sources = { read: Source[], found: Source[] };

/** The host to show and to ask an icon for: "www.example.com:8080" -> "example.com". */
export function siteOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

const own = (name: string) => (name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : name);

export function sourcesOf(turn: Turn): Sources {
  const read: Source[] = browserView(turn).pages.map((p) => ({ ...p, host: siteOf(p.url) }));
  const found: Source[] = [];
  const seen = new Set(read.map((s) => s.url));
  for (const e of turn.activity) {
    if (e.kind !== 'tool' || own(e.name) !== 'search' || !e.result || e.error) continue;
    for (const hit of searchHits(e.result)) {
      if (seen.has(hit.url)) continue;
      seen.add(hit.url);
      found.push({ ...hit, title: hit.title || siteOf(hit.url), host: siteOf(hit.url) });
    }
  }
  return { read, found };
}
