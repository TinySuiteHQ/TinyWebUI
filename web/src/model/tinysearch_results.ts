/**
 * TinySearch's result text, read for what the page shows of it: the pages a
 * scrape read and the hits a search found, each with its title and URL.
 * Only TinySearch's own shapes are read; anything else gives nothing.
 * Pure: no Vue, no DOM, and no other model module.
 */
import { webUrl } from './web_url.ts';

const unescape = (s: string) => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&');

function pairs(result: string | null, pattern: RegExp): { url: string, title: string }[] {
  const out: { url: string, title: string }[] = [];
  for (const m of (result ?? '').matchAll(pattern)) {
    const url = webUrl(unescape(m[2]!.trim()));
    if (url) out.push({ url, title: unescape(m[1]!.trim()) });
  }
  return out;
}

/** The pages a TinySearch scrape_urls result read: each ok <page>'s title and final URL. */
export const readPages = (result: string | null) =>
  pairs(result, /<page index="\d+" status="ok">\s*<question>[\s\S]*?<\/question>\s*<title>\s*([\s\S]*?)\s*<\/title>\s*<url>\s*([\s\S]*?)\s*<\/url>/g);

/** The hits in a TinySearch search result: each <result>'s title and URL. */
export const searchHits = (result: string | null) =>
  /<search_results>/.test(result ?? '')
    ? pairs(result, /<result index="\d+">\s*<title>\s*([\s\S]*?)\s*<\/title>\s*<url>\s*([\s\S]*?)\s*<\/url>/g)
    : [];
