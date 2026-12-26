import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../server/server.ts';
import { Store, ALL_USERS } from '../server/store/index.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('history cursors keep turns together and leave image bytes to the image endpoint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tinywebui-history-pages-'));
  const dbPath = join(dir, 'test.db');
  const store = new Store(dbPath);
  const chat = store.chats.create({ title: 'Paged' }, ALL_USERS);
  const other = store.chats.create({ title: 'Other' }, ALL_USERS);
  for (let i = 0; i < 5; i++) {
    store.messages.add(chat.id, { role: 'user', content: 'Question ' + i,
      ...(i === 4 ? { images: [{ mime: 'image/png', data: 'AAAA' }] } : {}) });
    store.messages.add(chat.id, { role: 'assistant', content: 'Answer ' + i });
  }
  store.close();
  const srv = await start({ port: 0, configFile: false, mcpServers: {}, dbPath,
    config: { authMode: 'local', retrieval: { mode: 'lexical' } } });
  try {
    const base = `http://127.0.0.1:${srv.address().port}/api/chats/`;
    const page = async (q = '') => (await fetch(base + chat.id + q)).json();
    const latest = await page('?limit=2');
    assert.deepEqual(latest.page, { start: 6, end: 10, hasEarlier: true, hasLater: false });
    assert.deepEqual(latest.messages.map((m) => m.seq), [6, 7, 8, 9]);
    const [image] = latest.messages[2].images;
    assert.equal(image.data, undefined);
    const bytes = await fetch(base + `${chat.id}/image/${image.messageId}/0`);
    assert.equal(bytes.status, 200);
    assert.equal(bytes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), Buffer.from('AAAA', 'base64'));
    assert.equal((await fetch(base + `${other.id}/image/${image.messageId}/0`)).status, 404);
    assert.deepEqual((await page('?limit=2&before=6')).messages.map((m) => m.seq), [2, 3, 4, 5]);
    assert.deepEqual((await page('?limit=2&after=6')).messages.map((m) => m.seq), [6, 7, 8, 9]);
    assert.deepEqual((await page('?limit=2&around=5')).messages.map((m) => m.seq), [2, 3, 4, 5]);
    assert.equal((await page()).messages[8].images[0].data, 'AAAA');
  } finally {
    await srv.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
