/**
 * What the browser did in a turn, as a person would tell it: "Opening
 * example.com", "Clicking “Sign in”", and the pages it ended up on. Read from
 * the turn's tool steps alone, so a reopened chat tells it the same way.
 *
 * The browser is the search server's (tinysearch): browser_navigate opens a
 * page, browser_act does the rest, and each result starts with the page's
 * URL and title, then an aria snapshot whose lines carry `[ref=eN]`, which is
 * what a click or a typing step names as its target. scrape_urls reads pages
 * without a browser; it is opening pages all the same, so it is told too.
 * What was searched for (search) is kept beside the pages, for the list of
 * sources under a finished turn.
 */
import type { Turn, ToolStep } from './turn_model.ts';
import { readPages } from './tinysearch_results.ts';

export type BrowserStep = { id: string, text: string, url: string | null, title: string | null, running: boolean, failed: boolean };
export type BrowserPage = { url: string, title: string };
export type BrowserView = { steps: BrowserStep[], pages: BrowserPage[], searches: string[], running: boolean };

/** The tool's own name, after any server prefix (tinysearch__browser_act -> browser_act). */
const own = (name: string) => (name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : name);
const BROWSER_TOOLS = new Set(['browser_navigate', 'browser_act', 'scrape_urls']);
export const isBrowserStep = (s: ToolStep) => BROWSER_TOOLS.has(own(s.name));

/** The queries a search call asked: `items: [{ query }]`. */
function queries(args: Record<string, unknown>): string[] {
  const items = Array.isArray(args.items) ? args.items : [];
  return items.map((i) => String((i as { query?: unknown } | null)?.query ?? '').trim()).filter(Boolean);
}

/** The pages a scrape_urls call asked for: `items: [{ url }]`. */
function scraped(args: Record<string, unknown>): string[] {
  const items = Array.isArray(args.items) ? args.items : [];
  return items.map((i) => webUrl((i as { url?: unknown } | null)?.url)).filter((u): u is string => Boolean(u));
}

function argsOf(s: ToolStep): Record<string, unknown> {
  try {
    const v = JSON.parse(s.args || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}

const field = (result: string | null, name: string) => {
  const m = result ? new RegExp(`^- Page ${name}: (.*)$`, 'm').exec(result) : null;
  return m?.[1]?.trim() || null;
};

export { webUrl } from './web_url.ts';
import { webUrl } from './web_url.ts';

export function hostOf(url: string | null): string {
  if (!url) return '';
  try { return new URL(url).host.replace(/^www\./, ''); } catch { return url; }
}

/** What the element `ref` is, from the snapshot the previous step returned: `link “Sign in”`. */
function describeRef(snapshot: string | null, ref: unknown): string {
  const id = String(ref ?? '');
  if (!snapshot || !/^\w+$/.test(id)) return 'an element';
  const m = new RegExp(`-\\s*([\\w-]+)(?:\\s+"([^"\\n]*)")?[^\\n]*\\[ref=${id}\\]`).exec(snapshot);
  if (!m) return 'an element';
  return m[2] ? `${m[1]} “${m[2]}”` : (m[1] ?? 'an element');
}

function sayStep(s: ToolStep, args: Record<string, unknown>, lastSnapshot: string | null): string {
  if (own(s.name) === 'browser_navigate') return `Opening ${hostOf(webUrl(args.url)) || 'a page'}`;
  if (own(s.name) === 'scrape_urls') {
    const hosts = [...new Set(scraped(args).map(hostOf))];
    return hosts.length ? `Reading ${hosts.slice(0, 3).join(', ')}${hosts.length > 3 ? ` and ${hosts.length - 3} more` : ''}` : 'Reading pages';
  }
  switch (String(args.action ?? '')) {
    case 'look': return args.find ? `Looking for “${String(args.find)}”` : 'Reading the page';
    case 'click': return `Clicking ${describeRef(lastSnapshot, args.target)}`;
    case 'type': return `Typing “${String(args.text ?? '')}” into ${describeRef(lastSnapshot, args.target)}`;
    case 'wait_for': return 'Waiting for the page';
    case 'tabs': return 'Switching tabs';
    case 'close': return 'Closing the browser';
    default: return 'Using the browser';
  }
}

export function browserView(turn: Turn): BrowserView {
  const steps: BrowserStep[] = [];
  const pages: BrowserPage[] = [];
  const searches: string[] = [];
  let snapshot: string | null = null;
  for (const e of turn.activity) {
    if (e.kind === 'tool' && own(e.name) === 'search' && e.result && !e.error) {
      for (const q of queries(argsOf(e))) if (!searches.includes(q)) searches.push(q);
    }
    if (e.kind !== 'tool' || !isBrowserStep(e)) continue;
    const args = argsOf(e);
    const url = webUrl(field(e.result, 'URL')) ?? (own(e.name) === 'browser_navigate' ? webUrl(args.url) : own(e.name) === 'scrape_urls' ? (scraped(args)[0] ?? null) : null);
    const title = field(e.result, 'Title');
    const running = e.state === 'running' || e.state === 'waiting';
    steps.push({ id: e.id, text: sayStep(e, args, snapshot), url, title, running, failed: e.error || e.state === 'denied' });
    if (e.result && !e.error && own(e.name) !== 'scrape_urls') snapshot = e.result;
    // Each page once, in the order it was first reached, with its latest title.
    // A scrape's result names the pages it read, with their titles and where
    // they ended up; one without them (not TinySearch's shape) falls back to
    // the pages it asked for.
    const read = own(e.name) === 'scrape_urls' ? readPages(e.result).map((p) => ({ u: p.url, t: p.title || null })) : [];
    const reached = own(e.name) === 'scrape_urls'
      ? (read.length ? read : scraped(args).map((u) => ({ u, t: null as string | null })))
      : url ? [{ u: url, t: title }] : [];
    if (e.result && !e.error) {
      for (const { u, t } of reached) {
        const seen = pages.find((p) => p.url === u);
        if (seen) { if (t) seen.title = t; }
        else pages.push({ url: u, title: t || hostOf(u) });
      }
    }
  }
  return { steps, pages, searches, running: !turn.done && steps.some((s) => s.running) };
}
