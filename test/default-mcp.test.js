// A new install, with no mcp.json yet, starts with the TinySuite servers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createConfigSource } from '../server/config/config.ts';
import { bundledParallelTools, isBundled, withCurrentFloor } from '../server/config/bundled.ts';
import { McpHub } from '../server/mcp.ts';
import { approvalFor } from '../server/config/approval.ts';
import { serversIdentityProblems } from '../server/access/mcp_identity.ts';
import { serveProblems } from '../server/mcp_serve.ts';

const fresh = () => mkdtempSync(join(tmpdir(), 'twui-default-mcp-'));
const valid = (servers) => [...serversIdentityProblems(servers), ...Object.entries(servers).flatMap(([n, s]) => serveProblems(n, s))];

test('no mcp.json, with sign-in: TinySearch and TinyContext served per person by uvx', () => {
  const source = createConfigSource({ configFile: join(fresh(), 'tinywebui.config.json') });
  const servers = source.loadMcpServers();
  assert.deepEqual(Object.keys(servers).sort(), ['tinycontext', 'tinysearch']);
  const { tinysearch, tinycontext } = servers;
  assert.equal(tinysearch.command, 'uvx');
  assert.ok(tinysearch.args.includes('tinysuite-search[server]>=0.7.7'), 'the first release whose lookups are marked read-only');
  assert.equal(tinycontext.command, 'uvx');
  assert.ok(tinycontext.args.includes('tinysuite-context[server]>=0.5.6'));
  assert.deepEqual(valid(servers), []);
  // Each in its own multi-user mode, every call proven with a proxy token.
  assert.deepEqual(tinycontext.identity, { header: 'X-TinyContext-User-Id' });
  assert.equal(tinycontext.env.TINYCONTEXT_TENANCY, 'proxy-header');
  assert.equal(tinycontext.env.TINYCONTEXT_TRUSTED_PROXY_CIDRS, '127.0.0.1/32');
  assert.deepEqual(tinycontext.serve.secrets, ['TINYCONTEXT_TENANT_SECRET']);
  assert.equal(tinycontext.serve.proxyToken.env, 'TINYCONTEXT_TRUSTED_PROXY_TOKEN');
  assert.deepEqual(tinysearch.identity, { header: 'X-TinySearch-User-Id' });
  assert.equal(tinysearch.serve.proxyToken.header, 'X-TinySearch-Proxy-Token');
  // Recording what was searched stays opt-in.
  assert.equal(tinysearch.env.TINYSEARCH_ACTIVITY, undefined);
  // No secret is written into mcp.json: tokens are made per launch, the tenant secret is stored.
  assert.ok(!/[0-9a-f]{32}/.test(JSON.stringify(servers)));
  // The MCP panel shows the same servers, so saving it keeps them.
  assert.deepEqual(JSON.parse(source.readMcpFile()).mcpServers, servers);
});

test('their data, models and config live under TinyWebUI\'s own folder', () => {
  for (const authMode of ['multiuser', 'local']) {
    const source = createConfigSource({ configFile: join(fresh(), 'tinywebui.config.json'), config: { authMode } });
    const { tinysearch, tinycontext } = source.loadMcpServers();
    const paths = Object.entries({ ...tinysearch.env, ...tinycontext.env }).filter(([k]) => /_(DIR|PATH|DB)$/.test(k));
    assert.ok(paths.length >= 6, authMode);
    for (const [key, value] of paths) assert.match(value, /^\$\{TINYWEBUI_DATA_DIR\}\/mcp\/tiny(search|context)\//, `${authMode} ${key}`);
  }
});

test('no mcp.json, no sign-in: one person, so plain stdio', () => {
  const source = createConfigSource({ configFile: join(fresh(), 'tinywebui.config.json'), config: { authMode: 'local' } });
  const servers = source.loadMcpServers();
  for (const spec of Object.values(servers)) {
    assert.equal(spec.serve, undefined);
    assert.equal(spec.identity, undefined);
  }
  assert.equal(servers.tinysearch.env.TINYSEARCH_MANAGEMENT, 'on');
  assert.equal(servers.tinycontext.env.TINYCONTEXT_MANAGEMENT, 'on');
  assert.deepEqual(valid(servers), []);
});

test('a served server\'s secret is generated once and kept in the secrets file', () => {
  const dir = fresh();
  const source = createConfigSource({ configFile: join(dir, 'tinywebui.config.json') });
  assert.equal(source.dataDir(), dir);
  const first = source.mcpSecret('tinycontext', 'TINYCONTEXT_TENANT_SECRET');
  assert.match(first, /^[0-9a-f]{64}$/);
  const again = createConfigSource({ configFile: join(dir, 'tinywebui.config.json') });
  assert.equal(again.mcpSecret('tinycontext', 'TINYCONTEXT_TENANT_SECRET'), first, 'stable across restarts');
  assert.notEqual(again.mcpSecret('other', 'TINYCONTEXT_TENANT_SECRET'), first, 'one per server');
  const stored = JSON.parse(readFileSync(again.secretsPath(), 'utf8'));
  assert.equal(stored.mcp.tinycontext.TINYCONTEXT_TENANT_SECRET, first);
});

test('any mcp.json, even an empty one, replaces the defaults', () => {
  const dir = fresh();
  writeFileSync(join(dir, 'mcp.json'), '{ "mcpServers": {} }\n');
  const source = createConfigSource({ configFile: join(dir, 'tinywebui.config.json') });
  assert.deepEqual(source.loadMcpServers(), {});
});

test('servers set in code replace the defaults', () => {
  const source = createConfigSource({ configFile: false, mcpServers: {} });
  assert.deepEqual(source.loadMcpServers(), {});
});

test('the MCP page lists TinySuite servers as bundled, by package, not by name', () => {
  for (const authMode of ['multiuser', 'local']) {
    const source = createConfigSource({ configFile: join(fresh(), 'tinywebui.config.json'), config: { authMode } });
    for (const [name, spec] of Object.entries(source.loadMcpServers())) assert.ok(isBundled(spec), `${authMode} ${name}`);
  }
  const uvx = (from) => ({ command: 'uvx', args: ['--python', '3.12', '--from', from, 'tinysearch'] });
  // Renamed in mcp.json, or with a raised version floor: still TinySuite's own.
  assert.ok(isBundled(uvx('tinysuite-search[server]>=0.9.0')));
  assert.ok(isBundled(uvx('tinysuite-context')));
  // Called "tinysearch" but run from something else: someone's own server.
  assert.equal(isBundled(uvx('tinysearch-fork[server]')), false);
  assert.equal(isBundled({ command: 'npx', args: ['-y', 'tinysuite-search'] }), false);
  assert.equal(isBundled({ url: 'https://example.com/mcp' }), false);
  assert.equal(isBundled({ command: 'uvx', args: ['tinysuite-search'] }), false, 'no --from: the package is not named');
});

test('the bundled servers\' stateless read tools run alongside each other', () => {
  const uvxFrom = (from) => ({ command: 'uvx', args: ['--python', '3.12', '--from', from, 'tinysearch'] });
  assert.deepEqual([...bundledParallelTools(uvxFrom('tinysuite-search[server]'))].sort(),
    ['get_current_datetime', 'scrape_urls', 'search']);
  assert.deepEqual([...bundledParallelTools(uvxFrom('tinysuite-context[server]'))].sort(),
    ['get_memory', 'list_memories', 'recall_memories']);
  assert.ok(!bundledParallelTools(uvxFrom('tinysuite-search[server]')).has('browser_act'), 'stateful browser calls stay sequential');
  assert.equal(bundledParallelTools({ command: 'node', args: ['server.js'] }).size, 0, 'only the servers we ship get the hint');
  assert.equal(bundledParallelTools(uvxFrom('tinysearch-fork[server]')).size, 0, 'a different package does not');
});

test('running in parallel does not skip approval, the server\'s read-only mark does, and both go with the server', async () => {
  const spec = { command: 'uvx', args: ['--python', '3.12', '--from', 'tinysuite-search[server]', 'tinysearch'] };
  const hub = new McpHub({ tinysearch: spec });
  const client = {
    listTools: async () => ({ tools: [
      { name: 'search', inputSchema: { type: 'object' } },
      { name: 'scrape_urls', inputSchema: { type: 'object' } },
      { name: 'get_current_datetime', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
      { name: 'browser_act', inputSchema: { type: 'object' } }
    ] })
  };
  hub.clients.set('tinysearch', client);
  hub.open = async () => client;
  hub.discoverManagement = async () => {};
  await hub.attach('tinysearch', hub.servers.tinysearch); // the hub's own copy: any other counts as an outdated config
  assert.equal(hub.executionMode('tinysearch__search'), 'parallel');
  assert.equal(hub.executionMode('tinysearch__scrape_urls'), 'parallel');
  for (const name of ['tinysearch__search', 'tinysearch__scrape_urls']) {
    assert.equal(approvalFor({ toolApproval: 'writes' }, hub, name, {}), 'ask', `${name} still waits for approval`);
  }
  assert.equal(approvalFor({ toolApproval: 'writes' }, hub, 'tinysearch__get_current_datetime', {}), 'auto');
  assert.equal(hub.isIdempotent('tinysearch__search'), false, 'search results can change');
  assert.equal(hub.executionMode('tinysearch__browser_act'), 'sequential');

  // Something else put under the same name does not inherit it.
  await hub.detach('tinysearch');
  assert.equal(hub.executionMode('tinysearch__search'), 'sequential');
});

// An mcp.json from an older TinyWebUI still launches what this one needs.
const fromOf = (spec) => spec.args[spec.args.indexOf('--from') + 1];
const uvx = (from) => ({ command: 'uvx', args: ['--python', '3.12', '--from', from, 'tinysearch'] });

test('an older bundled floor is raised at launch, and screenshots and site icons are on', () => {
  const old = { command: 'uvx', args: ['--python', '3.12', '--from', 'tinysuite-search[server]>=0.6.8', 'tinysearch'], env: { TINYSEARCH_MANAGEMENT: 'on' } };
  const now = withCurrentFloor(old);
  assert.equal(fromOf(now), 'tinysuite-search[server]>=0.7.7');
  assert.equal(now.env.TINYSEARCH_BROWSER_SCREENSHOTS, 'on');
  assert.equal(now.env.TINYSEARCH_SITE_ICONS, 'on');
  assert.equal(now.env.TINYSEARCH_MANAGEMENT, 'on');
  // The spec read from the file is left as it was.
  assert.equal(fromOf(old), 'tinysuite-search[server]>=0.6.8');
  assert.equal(old.env.TINYSEARCH_BROWSER_SCREENSHOTS, undefined);
  // Release numbers compare as numbers, and TinyContext's own floor applies to it.
  assert.equal(fromOf(withCurrentFloor(uvx('tinysuite-context[server]>=0.5.10'))), 'tinysuite-context[server]>=0.5.10');
  assert.equal(fromOf(withCurrentFloor(uvx('tinysuite-context[server]>=0.5.3'))), 'tinysuite-context[server]>=0.5.6');
});

test('a chosen pin, a newer floor and a set screenshots value are kept', () => {
  for (const from of ['tinysuite-search[server]==0.6.8', 'tinysuite-search[server]>=0.6,<0.7', 'tinysuite-search[server]>=0.9.0', 'tinysuite-search[server]~=0.7']) {
    assert.equal(fromOf(withCurrentFloor(uvx(from))), from, from);
  }
  const off = { ...uvx('tinysuite-search[server]>=0.7.7'), env: { TINYSEARCH_BROWSER_SCREENSHOTS: 'off' } };
  assert.equal(withCurrentFloor(off).env.TINYSEARCH_BROWSER_SCREENSHOTS, 'off');
  assert.equal(withCurrentFloor(off).env.TINYSEARCH_SITE_ICONS, 'on', 'each is its own choice');
  // Not bundled: returned untouched, the same object.
  const other = { command: 'npx', args: ['-y', 'tinysuite-search'] };
  assert.equal(withCurrentFloor(other), other);
  // Already current with both set: nothing to change, the same object.
  const current = { ...uvx('tinysuite-search[server]>=0.7.7'), env: { TINYSEARCH_BROWSER_SCREENSHOTS: 'on', TINYSEARCH_SITE_ICONS: 'off' } };
  assert.equal(withCurrentFloor(current), current);
});
