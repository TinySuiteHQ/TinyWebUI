/** A link a page may open: an http(s) URL, normalised, or null. Pure. */
/** An http(s) URL, or null: a page link is only ever drawn for those. */
export function webUrl(raw: unknown): string | null {
  try {
    const u = new URL(String(raw ?? ''));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch { return null; }
}
