import { json } from '../http.ts';
import { isSiteHost } from '../files/site_icons.ts';
import { FEATURE } from '../../shared/features.ts';
import type { Route, RouteDeps } from './types.ts';

/**
 * A site's icon by host, for the links to pages a reply used. Only what a
 * search server already sent with a result (server/files/site_icons.ts):
 * this never fetches anything itself. An icon is public, so anyone who can
 * chat may ask.
 */
export function faviconRoutes({ store }: Pick<RouteDeps, 'store'>): Route[] {
  return [
    { method: 'GET', path: /^\/api\/favicons\/([a-z0-9.-]{1,253})$/, feature: FEATURE.CHAT, handle: ({ res, params: [host] }) => {
      const icon = isSiteHost(host!) ? store.siteIcons.get(host!) : null;
      // Not yet: it may come with a later result, so a miss is not kept.
      if (!icon) { res.setHeader('cache-control', 'no-store'); return json(res, 404, { error: 'no icon' }); }
      res.writeHead(200, {
        'content-type': icon.mime,
        'content-length': icon.data.length,
        'cache-control': 'private, max-age=86400',
        // An SVG opened on its own would be a page of ours: no script, no forms, a download.
        ...(icon.mime === 'image/svg+xml'
          ? { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox", 'content-disposition': 'attachment' }
          : {})
      });
      res.end(icon.data);
    } }
  ];
}
