import { json } from '../http.ts';
import { FEATURE } from '../../shared/features.ts';
import { RASTER_TYPES } from '../files/image_type.ts';
import type { Route, RouteDeps } from './types.ts';
import type { OutputsReply } from '../../shared/api.ts';


// An SVG the model wrote is shown as an image. Served with a policy that runs
// nothing, so opening its URL directly cannot run a script on this origin.
const SVG_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

/**
 * Files the model made (store.outputs). Viewing serves an image as itself and
 * every text format as plain text, HTML included: a page the model wrote is
 * shown as its source, never run on this origin. `?download=1` hands over the
 * real type as an attachment, which the browser saves rather than opens.
 */
export function outputRoutes({ store }: Pick<RouteDeps, 'store'>): Route[] {
  return [
    // Everything the person's chats made, for the Files page.
    { method: 'GET', path: /^\/api\/outputs$/, feature: FEATURE.CHAT, handle: ({ res, auth }) =>
      json(res, 200, { outputs: store.outputs.library(auth.userId) } satisfies OutputsReply) },

    { method: 'GET', path: /^\/api\/outputs\/([\w.-]+)\/raw$/, feature: FEATURE.CHAT, handle: ({ req, res, auth, params: [id] }) => {
      const meta = store.outputs.get(id, auth.userId);
      const data = meta && store.outputs.data(id, auth.userId);
      if (!meta || !data) return json(res, 404, { error: 'no such file' });
      const download = new URL(req.url || '/', 'http://x').searchParams.get('download') === '1';
      const name = `filename*=UTF-8''${encodeURIComponent(meta.filename)}`;
      let type: string;
      if (download) type = RASTER_TYPES.has(meta.mime) || meta.mime === 'image/svg+xml' ? meta.mime : `${meta.mime}; charset=utf-8`;
      else if (RASTER_TYPES.has(meta.mime)) type = meta.mime;
      else if (meta.mime === 'image/svg+xml') { type = meta.mime; res.setHeader('content-security-policy', SVG_POLICY); }
      else type = 'text/plain; charset=utf-8';
      // An output never changes, so the browser may keep it.
      res.writeHead(200, {
        'content-type': type, 'content-length': data.length, 'cache-control': 'private, max-age=86400',
        'content-disposition': `${download ? 'attachment' : 'inline'}; ${name}`
      });
      res.end(data);
    } }
  ];
}
