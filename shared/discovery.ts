/**
 * Catalog identities for Discover. Kept here because both the settings page
 * (a draft) and the server's background discovery (the saved catalog) must
 * agree on which entries Discover owns.
 */

export interface DiscoveryCandidate {
  id?: string;
  model?: string;
  label?: string;
  discovered?: boolean;
}

/** The id Discover gives a provider model when it first lists it. */
export function discoveryId(providerId: string): string {
  return providerId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'model';
}

/**
 * Whether an entry came from Discover. New entries carry the flag explicitly.
 * Entries from before the flag did not, so those are recognized only when the
 * id looks generated from the provider model id and the label is that same
 * model id. A hand-added entry with a different label, or with the flag false,
 * is never removed automatically.
 */
export function looksDiscovered(m: DiscoveryCandidate): boolean {
  if (m.discovered === true) return true;
  if (m.discovered === false) return false;
  const model = (m.model || '').trim();
  const label = (m.label || '').trim();
  if (!model || !label || label !== model) return false;
  const id = (m.id || '').trim();
  // A simple id equal to the provider id is how a hand-written entry is
  // usually made. Only an id that differs from the model (the generated form)
  // is evidence this one came from Discover.
  if (id === model) return false;
  const base = discoveryId(model);
  return id === base || (id.startsWith(base) && /^-\d+$/.test(id.slice(base.length)));
}

/** A generated id that no current entry uses, suffixing -2, -3, ... on a clash. */
export function freshDiscoveryId(providerId: string, taken: (id: string) => boolean): string {
  const base = discoveryId(providerId);
  let id = base;
  for (let n = 2; taken(id); n++) id = `${base}-${n}`;
  return id;
}
