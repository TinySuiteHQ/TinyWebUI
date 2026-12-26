import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store/index.ts';

test('unread aggregates include an old folder outside the sidebar page', () => {
  const store = new Store(':memory:');
  try {
    const { id } = store.chats.create({ title: 'Old chat', createdAt: 1 }, null);
    store.chats.organize(id, { folder: 'Research' }, null);
    store.chats.deliver(id, store.messages.add(id, { role: 'assistant', content: 'Result' }));
    for (let i = 0; i < 201; i++) store.chats.create({ title: 'New chat' }, null);
    assert.ok(!store.chats.list(200, null).some((c) => c.id === id));
    assert.equal(store.chats.unreadChats(null).unread.size, 1);
    assert.deepEqual(store.chats.unreadChats(null).folders, { Research: 1 });
    assert.equal(store.chats.unreadChats('someone else').unread.size, 0);
  } finally { store.close(); }
});

test('legacy unread marks and counts migrate once and keep their messages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tinywebui-deliveries-'));
  const path = join(dir, 'store.db');
  let store;
  try {
    store = new Store(path);
    const { id } = store.chats.create({ title: 'Counted' }, null);
    const timestamp = store.chats.create({ title: 'Timestamp only' }, null).id;
    store.messages.add(id, { role: 'assistant', content: 'Saved reply' });
    store.db.prepare('UPDATE chats SET unread_at = 100, unread_count = 8 WHERE id = ?').run(id);
    store.db.prepare('UPDATE chats SET unread_at = 100 WHERE id = ?').run(timestamp);
    store.db.exec('PRAGMA user_version = 23');
    store.close();
    for (let boot = 0; boot < 2; boot++) {
      store = new Store(path);
      assert.equal(store.chats.unread(id).count, 8);
      assert.equal(store.chats.unread(timestamp).count, 1);
      assert.equal(store.messages.list(id)[0].content, 'Saved reply');
      store.close();
      store = undefined;
    }
  } finally { store?.close(); rmSync(dir, { recursive: true, force: true }); }
});
