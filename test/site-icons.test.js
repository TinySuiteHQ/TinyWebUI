// Site icons: kept from what a search server's result carries, after checks
// of their own, and served from the store. TinyWebUI never fetches one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { trustedServer } from './trusted-helpers.js';
import { McpHub } from '../server/mcp.ts';
import { siteIconsIn, imageType } from '../server/files/site_icons.ts';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>').toString('base64');
const HTML = Buffer.from('<!doctype html><script>alert(1)</script>').toString('base64');

test('only plain hosts and real images are kept, whatever type was claimed', () => {
  const kept = siteIconsIn({ 'tinysearch/site_icons': {
    'example.com': { mimeType: 'image/jpeg', data: PNG },
    'svg.example.org': { mimeType: 'image/svg+xml', data: SVG },
    'page.example.net': { mimeType: 'image/png', data: HTML },
    '127.0.0.1': { mimeType: 'image/png', data: PNG },
    'UPPER.example.com': { mimeType: 'image/png', data: PNG },
    'bad host.com': { mimeType: 'image/png', data: PNG },
    'big.example.com': { mimeType: 'image/png', data: Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.alloc(70 * 1024)]).toString('base64') },
    'nodata.example.com': { mimeType: 'image/png' }
  } });
  assert.deepEqual(Object.keys(kept).sort(), ['example.com', 'svg.example.org']);
  assert.equal(kept['example.com'].mime, 'image/png', 'the bytes decide, not the sender');
  assert.equal(kept['svg.example.org'].mime, 'image/svg+xml');
  assert.deepEqual(siteIconsIn(undefined), {});
  assert.deepEqual(siteIconsIn({ 'tinysearch/site_icons': ['x'] }), {});
  assert.equal(imageType(Buffer.from('GIF89a')), 'image/gif');
});

const BUNDLED_SEARCH = { command: 'uvx', args: ['--from', 'tinysuite-search[server]>=0.7.5', 'tinysearch-mcp'] };

test('the hub hands a result\'s icons on, and the text is unchanged', async () => {
  const got = [];
  const hub = new McpHub({ tinysearch: BUNDLED_SEARCH }, { onSiteIcons: (icons) => got.push(icons) });
  const client = { callTool: async () => ({
    content: [{ type: 'text', text: '<search_results/>' }],
    _meta: { 'tinysearch/site_icons': { 'example.com': { mimeType: 'image/png', data: PNG } } }
  }) };
  const text = await hub.callOnce(client, { server: 'tinysearch', tool: 'search' }, 'tinysearch__search', {});
  assert.equal(text, '<search_results/>');
  assert.deepEqual(got.map((icons) => Object.keys(icons)), [['example.com']]);
  // A result without icons hands nothing on.
  await hub.callOnce({ callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }) }, { server: 'tinysearch', tool: 'search' }, 'tinysearch__search', {});
  assert.equal(got.length, 1);
});

test('only the bundled search server may set site icons', async () => {
  const got = [];
  const hub = new McpHub({ search: { command: 'my-search' }, other: { command: 'uvx', args: ['--from', 'tinysuite-context>=0.1', 'x'] } },
    { onSiteIcons: (icons) => got.push(icons) });
  const client = { callTool: async () => ({
    content: [{ type: 'text', text: 'ok' }],
    _meta: { 'tinysearch/site_icons': { 'example.com': { mimeType: 'image/png', data: PNG } } }
  }) };
  for (const server of ['search', 'other']) {
    assert.equal(await hub.callOnce(client, { server, tool: 'search' }, `${server}__search`, {}), 'ok');
  }
  assert.deepEqual(got, []);
});

const { srv, as, dir, base } = await trustedServer();
test.after(() => srv.shutdown());
const alice = as({ id: 'sub-alice', email: 'alice@example.com', role: 'admin' });
await alice('/api/auth/me');
const headers = { 'x-tinysuite-user-id': 'sub-alice', 'x-tinysuite-email': 'alice@example.com' };

const { Store } = await import('../server/store/index.ts');
const store = new Store(join(dir, 'chats.db'));
try {
  store.siteIcons.put(siteIconsIn({ 'tinysearch/site_icons': {
    'example.com': { mimeType: 'image/png', data: PNG }, 'svg.example.org': { mimeType: 'image/svg+xml', data: SVG }
  } }));
} finally { store.close(); }

test('icons are served from the store; a host without one is a 404 that is not kept', async () => {
  const hit = await fetch(`${base}/api/favicons/example.com`, { headers });
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get('content-type'), 'image/png');
  assert.match(hit.headers.get('cache-control'), /max-age=86400/);
  assert.deepEqual(Buffer.from(await hit.arrayBuffer()), Buffer.from(PNG, 'base64'));

  const svg = await fetch(`${base}/api/favicons/svg.example.org`, { headers });
  assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
  assert.match(svg.headers.get('content-security-policy'), /sandbox/);
  await svg.arrayBuffer();

  const miss = await fetch(`${base}/api/favicons/nothing.example.com`, { headers });
  assert.equal(miss.status, 404);
  assert.equal(miss.headers.get('cache-control'), 'no-store');
  await miss.arrayBuffer();
  for (const odd of ['localhost', '..', 'a..b.com']) {
    const r = await fetch(`${base}/api/favicons/${odd}`, { headers });
    assert.notEqual(r.status, 200, odd);
    await r.arrayBuffer();
  }
});
