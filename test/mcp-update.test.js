// McpHub.update: a changed mcp.json touches only the servers that changed,
// also while one of them is still connecting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { McpHub } from '../server/mcp.ts';
import { testServer } from '../server/mcp_test.ts';
import { startMcpHttpServer } from './mcp-http-fixture.js';

/** Accepts a connection and never answers. */
async function silent(t) {
  const http = createServer(() => {});
  await new Promise((r) => http.listen(0, '127.0.0.1', r));
  t.after(() => { http.closeAllConnections(); http.close(); });
  return `http://127.0.0.1:${http.address().port}/mcp`;
}

test('a server changed while it connects ends up on its new configuration, once', async (t) => {
  const up = await startMcpHttpServer();
  t.after(() => up.close());
  const hub = new McpHub({ slow: { url: await silent(t) } });
  t.after(() => hub.close());
  const first = hub.connect();
  await new Promise((r) => setTimeout(r, 50));
  await hub.update({ slow: { url: up.url } });
  await first;
  assert.deepEqual(hub.tools.map((d) => d.function.name), ['slow__whoami']);
  assert.deepEqual(hub.errors, []);
  assert.equal(hub.attaching.size, 0);
  assert.equal(hub.retries.size, 0);
  assert.equal(await hub.call('slow__whoami', {}, {}), 'identity=null');
});

test('a server removed while it is being retried is not retried again', async () => {
  const hub = new McpHub({ gone: { url: 'http://127.0.0.1:9/mcp' } });
  hub.retryDelay = { first: 10, max: 10 };
  await hub.connect();
  await hub.update({});
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual([hub.errors, hub.retries.size, hub.inventory().servers.length], [[], 0, 0]);
  await hub.close();
});

test('a test gives up on a server that never answers', async (t) => {
  const out = await testServer('slow', { url: await silent(t) }, { dataDir: '/tmp', secret: () => 'x', timeoutMs: 100 });
  assert.equal(out.ok, false);
  assert.match(out.error, /did not answer/);
});
