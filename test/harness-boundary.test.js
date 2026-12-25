// server/harness/ is the model-facing core: request shape, the loop, history
// validity. It must stay usable without the server, so it imports nothing
// from the app -- no store, tools, MCP or config -- only its own files,
// shared/ and node built-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const dir = new URL('../server/harness/', import.meta.url);

test('server/harness imports only itself, shared/ and node built-ins', () => {
  const bad = [];
  for (const file of readdirSync(dir).filter((f) => /\.[jt]s$/.test(f))) {
    const src = readFileSync(new URL(file, dir), 'utf8');
    for (const [, spec] of src.matchAll(/^\s*(?:import|export)[^'"]*?from\s+['"]([^'"]+)['"]/gm)) {
      if (spec.startsWith('node:') || spec.startsWith('../../shared/')) continue;
      if (spec.startsWith('./') && !spec.slice(2).includes('/')) continue;
      bad.push(`${file}: ${spec}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('shared contracts have no application imports and server SQLite stays in the store', () => {
  const sources = (dir) => readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const file = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
      return entry.isDirectory() ? sources(file) : entry.name.endsWith('.ts') ? [file] : [];
    });
  const shared = new URL('../shared/', import.meta.url);
  for (const file of sources(shared)) {
    const src = readFileSync(file, 'utf8');
    for (const [, spec] of src.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) {
      assert.ok(spec.startsWith('./') && new URL(spec, file).href.startsWith(shared.href), `${file.pathname} imports ${spec}`);
    }
  }
  for (const file of sources(new URL('../server/', import.meta.url))) {
    if (file.pathname.includes('/server/store/')) continue;
    assert.doesNotMatch(readFileSync(file, 'utf8'), /(?:from\s+['"]node:sqlite|\bstore\.db\b)/, file.pathname);
  }
});
