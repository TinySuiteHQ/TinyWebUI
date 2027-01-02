// Cache statistics: hit share over reporting providers only, saving as reported.
import test from 'node:test';
import assert from 'node:assert/strict';

import { Store, ALL_USERS } from '../server/store/index.ts';

test('cache hit share ignores providers that report no cache figures; saving is only what was reported', () => {
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  const reply = (usage) => {
    store.messages.add(chat.id, { role: 'user', content: 'q' });
    store.messages.add(chat.id, { role: 'assistant', content: 'a', usage });
  };
  reply({ prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 800 }, cache_discount: 0.002 });
  reply({ input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 900 });
  reply({ prompt_tokens: 5000, completion_tokens: 10 });

  const { cache } = store.usage.statistics(ALL_USERS);
  assert.equal(cache.reportedRounds, 2);
  assert.equal(cache.input, 2000, 'the silent provider is not counted as a miss');
  assert.equal(cache.cached, 800);
  assert.equal(cache.written, 900);
  assert.equal(cache.hitShare, 0.4);
  assert.equal(cache.saved, 0.002);
  assert.equal(cache.savedRounds, 1);
});

test('no cache figures at all leaves hit share and saving unknown, not zero', () => {
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  store.messages.add(chat.id, { role: 'user', content: 'q' });
  store.messages.add(chat.id, { role: 'assistant', content: 'a', usage: { prompt_tokens: 10, completion_tokens: 1 } });
  const { cache } = store.usage.statistics(ALL_USERS);
  assert.equal(cache.hitShare, null);
  assert.equal(cache.saved, null);
});

test('each cache miss gets one cause, and rounds with nothing to compare are not judged', () => {
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  const t0 = Date.now();
  // created_at is set on insert; rewrite it so the idle gap is under test control.
  const reply = (usage, at) => {
    store.messages.add(chat.id, { role: 'user', content: 'q' });
    const seq = store.messages.add(chat.id, { role: 'assistant', content: 'a', usage });
    store.db.prepare('UPDATE messages SET created_at = ? WHERE chat_id = ? AND seq = ?').run(at, chat.id, seq);
  };
  const u = (cached, prefix, provider = 'A') =>
    ({ prompt_tokens: 1000, completion_tokens: 1, prompt_tokens_details: { cached_tokens: cached }, prefix, provider });
  reply(u(0, { matched: 0, previous: null }), t0);                       // first: not judged
  reply(u(900, { matched: 2, previous: 2 }), t0 + 1000);                 // hit
  reply(u(0, { matched: 1, previous: 4 }), t0 + 2000);                   // we changed the prefix
  reply(u(0, { matched: 3, previous: 5, stubSwap: true }), t0 + 2500);   // a result went to its stub, as planned
  reply(u(0, { matched: 6, previous: 6 }, 'B'), t0 + 3000);              // other upstream
  reply(u(0, { matched: 8, previous: 8 }, 'B'), t0 + 3000 + 10 * 60e3);  // idle too long
  reply(u(0, { matched: 10, previous: 10 }, 'B'), t0 + 3000 + 11 * 60e3);// no excuse
  reply(u(0, { matched: 0, previous: null }, 'B'), t0 + 3000 + 12 * 60e3); // after restart: not judged

  const { cache } = store.usage.statistics(ALL_USERS);
  assert.equal(cache.judged, 6);
  assert.deepEqual(cache.misses, { prefix: 1, switch: 1, expired: 1, stub: 1, provider: 1 });
});

test('the cache saving is worked out from charged input cost when the provider does not report it', () => {
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  const full = 0.3e-6, cached = 0.006e-6;
  for (const [inTok, hit] of [[7000, 0], [11000, 7800], [17000, 11600]]) {
    const inputCost = (inTok - hit) * full + hit * cached;
    store.messages.add(chat.id, { role: 'user', content: 'q' });
    store.messages.add(chat.id, { role: 'assistant', content: 'a', model: 'm', usage: {
      prompt_tokens: inTok, completion_tokens: 10, prompt_tokens_details: { cached_tokens: hit },
      cost: inputCost + 1e-5, cost_details: { upstream_inference_prompt_cost: inputCost }, provider: 'P' } });
  }
  const { cache } = store.usage.statistics(ALL_USERS);
  const saved = (7800 + 11600) * (full - cached);
  assert.ok(Math.abs(cache.saved - saved) < 1e-12, `${cache.saved} vs ${saved}`);
  assert.equal(cache.rates.length, 1);
  assert.ok(cache.savedShare > 0 && cache.savedShare < 1);
});

test('no saving is claimed when one price cannot explain every request', () => {
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  for (const [inTok, hit, inputCost] of [[1000, 0, 3e-4], [1000, 500, 1.5e-4], [1000, 900, 2.9e-4]]) {
    store.messages.add(chat.id, { role: 'user', content: 'q' });
    store.messages.add(chat.id, { role: 'assistant', content: 'a', usage: {
      prompt_tokens: inTok, completion_tokens: 1, prompt_tokens_details: { cached_tokens: hit },
      cost: inputCost, cost_details: { upstream_inference_prompt_cost: inputCost } } });
  }
  assert.equal(store.usage.statistics(ALL_USERS).cache.saved, null);
});

test('statistics narrow to a model, or to one upstream of it, and list both as choices', () => {
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  const reply = (model, provider, cost) => {
    store.messages.add(chat.id, { role: 'user', content: 'q' });
    store.messages.add(chat.id, { role: 'assistant', content: 'a', model, usage: { prompt_tokens: 10, completion_tokens: 1, cost, provider } });
  };
  reply('m1', 'A', 1); reply('m1', 'B', 2); reply('m2', 'A', 4);

  const all = store.usage.statistics(ALL_USERS);
  assert.equal(all.reportedCost, 7);
  assert.deepEqual(all.targets, [{ model: 'm1', providers: ['A', 'B'] }, { model: 'm2', providers: ['A'] }]);
  assert.equal(store.usage.statistics(ALL_USERS, { model: 'm1' }).reportedCost, 3);
  const one = store.usage.statistics(ALL_USERS, { model: 'm1', provider: 'B' });
  assert.equal(one.reportedCost, 2);
  assert.equal(one.completedAnswers, 1);
  assert.deepEqual(one.targets, all.targets, 'the choices do not shrink with the filter');
  const days = store.usage.rollup(ALL_USERS, { model: 'm1', provider: 'A' });
  assert.equal(days.reduce((n, d) => n + d.in, 0), 10);
});

test('usage reports reconcile scoped reply and background rows across filters', () => {
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 'Planning' });
  const replyId = store.messages.add(chat.id, { role: 'assistant', content: 'a', model: 'm', usage: {
    prompt_tokens: 10, completion_tokens: 2, total_cost: 0, provider: 'Upstream'
  } });
  store.usage.addAuxiliary(chat.id, { kind: 'title', model: 'm', usage: { prompt_tokens: 3, total_cost: 0.02 } });
  const other = store.chats.create({ title: 'Other' });
  store.messages.add(other.id, { role: 'assistant', content: 'a', model: 'other', usage: { input_tokens: 100 } });
  const timestamp = Date.UTC(2026, 0, 1, 23, 30);
  store.db.prepare('UPDATE messages SET created_at = ? WHERE chat_id = ? AND seq = ?').run(timestamp, chat.id, replyId);
  store.db.prepare('UPDATE aux_usage SET created_at = ?').run(timestamp);

  const filter = { report: true, conversation: chat.id, group: 'provider', start: timestamp, end: timestamp + 1, zone: 'Europe/Berlin' };
  const report = store.usage.report(ALL_USERS, filter);
  assert.deepEqual(report.total, { requests: 2, priced: 2, input: 13, output: 2, cached: 0, cost: 0.02 });
  assert.equal(report.background.requests, 1);
  assert.equal(report.timeline[0].key, '2026-01-02');
  assert.equal(report.breakdown.find((row) => row.key === 'Upstream').cost, 0);
  assert.equal(report.choices.conversation.length, 2);
  assert.equal(store.usage.report(ALL_USERS, { ...filter, provider: '' }).total.requests, 1);
  assert.equal(store.usage.report(ALL_USERS, { ...filter, request: 'checkpoint' }).total.requests, 0);
  assert.equal(store.usage.statistics(ALL_USERS, filter).rounds, 1);
  assert.equal(store.usage.rollup(ALL_USERS, filter)[0].in, 13);
  assert.equal(store.usage.report(ALL_USERS, { ...filter, start: timestamp + 1, end: timestamp + 2 }).total.requests, 0);
  store.close();
});

test('usage includes new requests after a fork is rewound into copied history', () => {
  const store = new Store(':memory:');
  try {
    const source = store.chats.create({ title: 'Source' });
    store.messages.add(source.id, { role: 'user', content: 'Old question' });
    const answer = store.messages.add(source.id, { role: 'assistant', content: 'Old answer', usage: { cost: 0.1 } });
    const fork = store.chats.fork(source.id, answer, { userId: null, withFiles: false }).chat;
    store.chats.truncateFrom(fork.id, answer);
    store.messages.add(fork.id, { role: 'assistant', content: 'New answer', usage: { cost: 0.23, prompt_tokens: 123 } });
    const filter = { report: true, conversation: fork.id };
    assert.equal(store.usage.report(null, filter).total.cost, 0.23);
    assert.equal(store.usage.statistics(null, filter).rounds, 1);
    assert.equal(store.usage.rollup(null, filter)[0].in, 123);
  } finally { store.close(); }
});

test('folder membership changes reject a stale snapshot that hides an old chat', () => {
  const store = new Store(':memory:');
  try {
    store.chats.createFolder('Research', null);
    for (let i = 0; i <= 200; i++) store.chats.create({ id: 'chat-' + i, title: 'Chat', createdAt: 1000 + i });
    store.chats.setFolderChats('Research', ['chat-0', 'chat-200'], null);
    const visible = store.chats.list(200, null).filter((chat) => chat.folder === 'Research').map((chat) => chat.id);
    assert.deepEqual(visible, ['chat-200']);
    assert.equal(store.chats.setFolderChats('Research', ['chat-200', 'chat-199'], null, visible), 'changed');
    assert.equal(store.chats.deleteFolder('Research', null, { withChats: true, expectedIds: visible }), 'changed');
    const complete = store.chats.list(-1, null).filter((chat) => chat.folder === 'Research').map((chat) => chat.id);
    assert.equal(store.chats.setFolderChats('Research', [...complete, 'chat-199'], null, complete), 3);
    assert.equal(store.chats.get('chat-0', null).folder, 'Research');
  } finally { store.close(); }
});

test('conversation labels distinguish assistants even when a chat has the same title', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const chat = store.chats.create({ title: 'Tiny' });
  const thread = store.chats.threadFor('tiny','Tiny',null).chat;
  for (const { id } of [chat, thread]) store.usage.addAuxiliary(id, {kind:'generate_image',model:'art',
    usage: {imageRequest:'generate_image',total_tokens:120}});
  const report = store.usage.report(ALL_USERS, {});
  assert.equal(report.breakdown.find(r => r.key === chat.id).activity, 'chat');
  assert.equal(report.breakdown.find(r => r.key === thread.id).activity, 'assistant');
  assert.equal(report.images.unsplit,240);
  assert.equal(report.images.reported,2);
  assert.equal(report.images.input,0);
  assert.equal(report.images.output,0);
});

test('image usage counts once per answer without adding chat rounds', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const { id } = store.chats.create({ title: 'Draw' });
  const usage = { imageRequest: 'edit_image', input_tokens: 30, output_tokens: 80, cost: 0.2 };
  store.messages.add(id, { role: 'user', content: 'Edit this' });
  store.messages.add(id, { role: 'assistant', content: '', tool_calls: [{ id: 'a', function: { name: 'edit_image', arguments: '{}' } }],
    usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.1 } });
  store.messages.add(id, { role: 'tool', tool_call_id: 'a', content: 'Edited', usage });
  store.usage.addAuxiliary(id, { kind: 'edit_image', model: 'art', usage });
  store.messages.add(id, { role: 'assistant', content: 'Done', usage: { prompt_tokens: 10, completion_tokens: 3, cost: 0.1 } });
  const stats = store.usage.statistics(ALL_USERS, { report: true });
  assert.equal(stats.averageAnswerTokens, 233);
  assert.equal(stats.averageAnswerCost, 0.4);
  assert.equal(stats.rounds, 2);
  const { total } = store.usage.report(ALL_USERS, {});
  assert.equal(total.requests, 3);
  assert.equal(total.input + total.output, 233);
});
