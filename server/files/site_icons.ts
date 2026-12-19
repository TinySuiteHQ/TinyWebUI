/**
 * Site icons a tool result carries for the person (TinySearch's
 * `_meta["tinysearch/site_icons"]`: host -> { mimeType, data }), checked
 * before they are kept: a plain host name, a small image, and bytes that are
 * that image by their own first bytes, never the sender's word.
 */
import { isIP } from 'node:net';
import type { SiteIcon } from '../store/site_icons.ts';
import { imageType } from './image_type.ts';

export { imageType };

export const SITE_ICONS_META = 'tinysearch/site_icons';
const ICON_LIMIT = 64 * 1024;
const MAX_ICONS = 32;
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** A site's name: lowercase labels with a dot, the last one not a number, and never an address. */
export const isSiteHost = (host: string) => HOST.test(host) && !isIP(host) && /[a-z]/.test(host.slice(host.lastIndexOf('.') + 1));

/** The icons in a result's _meta that pass the checks, by host; {} when there are none. */
export function siteIconsIn(meta: unknown): Record<string, SiteIcon> {
  const sent = (meta as Record<string, unknown> | null | undefined)?.[SITE_ICONS_META];
  if (!sent || typeof sent !== 'object' || Array.isArray(sent)) return {};
  const out: Record<string, SiteIcon> = {};
  for (const [host, icon] of Object.entries(sent).slice(0, MAX_ICONS)) {
    const data = (icon as { data?: unknown } | null)?.data;
    if (!isSiteHost(host) || typeof data !== 'string' || data.length > ICON_LIMIT * 4 / 3 + 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) continue;
    const bytes = Buffer.from(data, 'base64');
    const mime = bytes.length <= ICON_LIMIT ? imageType(bytes) : null;
    if (mime) out[host] = { mime, data: bytes };
  }
  return out;
}
