// The real server wiring: a CLI-style startup enables the provider watch and
// its first heartbeat discovers into the config file, while a manual entry stays.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockEndpoint = () => new Promise((resolve) => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'qwen', context_length: 8192 }] }));
    res.statusCode = 404;
    res.end('{}');
  });
  server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => server.close(done))
  }));
});

const waitFor = async (check, timeout = 5000) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      const value = await check();
      if (value) return value;
    } catch { /* the file may be mid-write */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for provider discovery');
};

test('startup provider discovery writes the catalog and the health route reports the heartbeat', async () => {
  const endpoint = await mockEndpoint();
  const dir = mkdtempSync(join(tmpdir(), 'tinywebui-provider-watch-'));
  const configFile = join(dir, 'tinywebui.config.json');
  const dbPath = join(dir, 'chats.db');
  writeFileSync(configFile, JSON.stringify({
    authMode: 'local',
    baseUrl: '',
    apiKey: '',
    model: 'manual',
    autoTitle: false,
    retrieval: { mode: 'lexical' },
    connectors: [{
      id: 'local',
      label: 'Local models',
      baseUrl: `${endpoint.url}/v1`,
      models: [
        { id: 'manual', label: 'Manual', model: 'vendor/manual', discovered: false },
        { id: 'stale', label: 'stale/old', model: 'stale/old', discovered: true }
      ]
    }]
  }, null, 2));

  const { start } = await import('../server/server.ts');
  const srv = await start({
    port: 0, host: '127.0.0.1', configFile, dbPath, mcpServers: {},
    providerWatch: true, watch: false
  });
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const models = await waitFor(() => {
      const written = JSON.parse(readFileSync(configFile, 'utf8'));
      const entries = written.connectors?.[0]?.models;
      return entries?.some((m) => m.model === 'qwen') ? entries : null;
    });
    assert.equal(models.some((m) => m.model === 'stale/old'), false, 'the stale Discover entry is removed');
    assert.equal(models.find((m) => m.model === 'vendor/manual').discovered, false, 'the manual entry stays');
    assert.equal(models.find((m) => m.model === 'qwen').discovered, true);
    assert.equal(models.find((m) => m.model === 'qwen').contextWindow, 8192);

    const health = await waitFor(async () => {
      const r = await fetch(`${base}/api/connectors/health`);
      assert.equal(r.status, 200);
      const body = await r.json();
      return body.providers?.['connector:local']?.state === 'online' ? body : null;
    });
    assert.equal(health.enabled, true);
    assert.ok(health.catalogRevision >= 1);
    assert.equal(health.providers['connector:local'].discoverable, true);
  } finally {
    await srv.shutdown();
    await endpoint.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* locked temp is harmless */ }
  }
});
