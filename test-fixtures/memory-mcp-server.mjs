// A small memory server with a management page, for tests: each store is kept
// apart by `storeOf(extra)`. Run as a program it is TinyContext over stdio as
// far as TinyWebUI can tell: one process, one database file, named by
// $TINYCONTEXT_MEMORY_DB_PATH (here a JSON file). Not a test file.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const MANIFEST = {
  contract: 'tinysuite.manage/1', id: 'fx', title: 'Fixture', icon: 'memory', version: '1',
  views: [
    { id: 'memories', title: 'Memories', kind: 'table', scope: 'user', resource: 'fx://views/memories/{params}', pageSize: 2, rowKey: 'id',
      columns: [{ key: 'content', label: 'Memory' }],
      actions: [{ id: 'delete', label: 'Delete', tool: 'delete_memory', args: { memory_id: '$row.id' }, destructive: true, confirm: 'Delete?' }] },
    { id: 'service', title: 'Service', kind: 'stats', scope: 'instance', resource: 'fx://views/service/{params}' }
  ]
};
let next = 1;

/** `store(extra)` answers { read(): string[][], write(rows) }: the caller's memories as [id, content]. */
export function addMemory(server, store) {
  const text = (uri, value) => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(value) }] });
  const say = (t) => ({ content: [{ type: 'text', text: t }] });
  server.registerResource('manifest', 'fx://manifest', { mimeType: 'application/vnd.tinysuite.manage+json' }, async (uri) => text(uri, MANIFEST));
  server.registerResource('memories', new ResourceTemplate('fx://views/memories/{params}', { list: undefined }), {}, async (uri, { params }, extra) => {
    const query = new URLSearchParams(decodeURIComponent(params));
    const all = store(extra).read();
    const offset = Number(query.get('offset') || 0), limit = Number(query.get('limit') || 50);
    return text(uri, { rows: all.slice(offset, offset + limit).map(([id, content]) => ({ id, content })), total: all.length, hasMore: offset + limit < all.length });
  });
  server.registerTool('save_memory', { annotations: { destructiveHint: false }, inputSchema: { content: z.string() } }, async ({ content }, extra) => {
    const s = store(extra);
    s.write([...s.read(), [`m${process.pid}-${next++}`, content]]);
    return say('saved');
  });
  server.registerTool('recall', { annotations: { readOnlyHint: true } }, async (extra) => say(store(extra).read().map(([, c]) => c).join(', ') || 'nothing'));
  server.registerTool('delete_memory', { inputSchema: { memory_id: z.string() } }, async ({ memory_id }, extra) => {
    const s = store(extra);
    s.write(s.read().filter(([id]) => id !== memory_id));
    return say('deleted');
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.env.TINYCONTEXT_MEMORY_DB_PATH;
  const server = new McpServer({ name: 'fake-tinycontext', version: '1.0.0' });
  addMemory(server, () => ({
    read: () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []),
    write: (rows) => writeFileSync(file, JSON.stringify(rows))
  }));
  await server.connect(new StdioServerTransport());
}
