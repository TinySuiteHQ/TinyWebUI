// The assistant chat: one per person, a messenger. Its parts in isolation
// first, then a whole assistant turn through the HTTP server against a fake
// provider and a real MCP server that stands in for TinySearch's browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

import { Store } from '../server/store/index.ts';
import { toView } from '../server/store/wire.ts';
import { browserView, webUrl } from '../web/src/model/browser_view.ts';
import { sourcesOf, siteOf } from '../web/src/model/sources.ts';
import { moodOf } from '../web/src/model/tiny_mood.ts';
import { dayKey, dayLabel } from '../web/src/core/when.ts';
import { noEmDash, emDashFilter } from '../server/assistant/assistant.ts';
import { ensureThread, assistantApproval, callReact, needsReply, DAILY_PROMPT, replyInstruction } from '../server/assistant/assistant.ts';
import { replyNote, splitReplyNote, quoteOf, isNothingToday, NOTHING_TODAY } from '../shared/assistant.ts';
import { EVENT } from '../shared/events.ts';
import { createModel, applyEvent, replay, finishTurn, type StoredMessage } from '../web/src/model/turn_model.ts';
import { startMcpHttpServer } from './mcp-http-fixture.js';

test('multiple check-ins accumulate until the thread owner reads them', () => {
  const store = new Store(':memory:');
  const { chat } = store.chats.threadFor('tiny', 'Tiny', null);
  const count = () => store.chats.unread(chat.id).count;
  const deliver = () => store.chats.deliver(chat.id, store.messages.add(chat.id, { role: 'assistant', content: 'check-in' }))!;
  assert.equal(count(), 0);
  const first = deliver();
  const second = deliver();
  assert.equal(store.chats.markRead(chat.id, 'other', second), false);
  assert.equal(count(), 2);
  assert.equal(store.chats.deliver(chat.id, store.messages.list(chat.id).at(-1)!.seq), null);
  store.chats.markRead(chat.id, null, first);
  assert.equal(count(), 1, 'a newer delivery stays unread');
  store.messages.deleteForChat(chat.id);
  assert.equal(count(), 0);
  store.close();
});

test('one assistant chat per person, made once, kept out of the chat list', () => {
  const store = new Store(':memory:');
  const a = store.chats.threadFor('tiny', 'Tiny', null);
  const b = store.chats.threadFor('tiny', 'Tiny', null);
  assert.equal(a.created, true);
  assert.equal(b.created, false);
  assert.equal(a.chat.id, b.chat.id);
  assert.equal(a.chat.kind, 'assistant');
  store.chats.create({ title: 'Ordinary' }, null);
  assert.deepEqual(store.chats.list(50, null).map((c) => c.title), ['Ordinary']);
  assert.equal(store.chats.findThread('tiny', null)!.id, a.chat.id);
});

test('the first assistant gets a daily check-in at 09:00 in the person\'s timezone, if they may have automations', () => {
  const store = new Store(':memory:');
  const tiny = store.assistants.byId('tiny')!;
  const chat = ensureThread(store, tiny, null, { timezone: 'Europe/Vienna', automations: true });
  const [daily] = store.automations.list(null);
  assert.equal(daily.chatId, chat.id);
  assert.equal(daily.cron, '0 9 * * *');
  assert.equal(daily.timezone, 'Europe/Vienna');
  assert.equal(daily.prompt, DAILY_PROMPT);
  ensureThread(store, tiny, null, { timezone: 'Europe/Vienna', automations: true });
  assert.equal(store.automations.list(null).length, 1, 'opening it again adds nothing');

  const other = new Store(':memory:');
  ensureThread(other, tiny, null, { timezone: 'Not/AZone', automations: true });
  assert.equal(other.automations.list(null)[0].timezone, 'UTC', 'a timezone that is not one falls back to UTC');
  const none = new Store(':memory:');
  ensureThread(none, tiny, null, { automations: false });
  assert.equal(none.automations.list(null).length, 0);
});

test('the assistant browses on its own and asks before it types', () => {
  assert.equal(assistantApproval('tinysearch__search', {}), 'auto');
  assert.equal(assistantApproval('web__scrape_urls', {}), 'auto', 'whatever the server is called');
  assert.equal(assistantApproval('tinysearch__browser_navigate', { url: 'https://x' }), 'auto');
  for (const action of ['look', 'click', 'hover', 'scroll', 'back', 'forward', 'wait_for', 'tabs', 'close']) {
    assert.equal(assistantApproval('tinysearch__browser_act', { action }), 'auto', action);
  }
  assert.equal(assistantApproval('tinysearch__browser_act', { action: 'type', text: 'hi', submit: true }), 'ask');
  for (const action of ['select', 'press']) assert.equal(assistantApproval('tinysearch__browser_act', { action }), 'ask', action);
  assert.equal(assistantApproval('tinysearch__browser_act', {}), 'ask', 'an unknown action asks');
  assert.equal(assistantApproval('mail__send', {}), null, 'anything else: the deployment decides');
});

test('react puts a reaction on the person\'s latest message', () => {
  const store = new Store(':memory:');
  const { chat } = store.chats.threadFor('tiny', 'Tiny', null);
  store.messages.add(chat.id, { role: 'user', content: 'first' });
  store.messages.add(chat.id, { role: 'assistant', content: 'ok' });
  const seq = store.messages.nextSeq(chat.id);
  store.messages.add(chat.id, { role: 'user', content: 'thanks!' });
  const seen: [number, string][] = [];
  assert.equal(callReact({ emoji: '👍' }, { store, chatId: chat.id, onReact: (s, e) => seen.push([s, e]) }), 'Reacted 👍.');
  assert.deepEqual(seen, [[seq, '👍']]);
  assert.match(callReact({ emoji: '🍕' }, { store, chatId: chat.id, onReact: () => {} }), /^Error: emoji must be one of/);
  store.messages.setReaction(chat.id, seq, 'user', '😂');
  const row = store.messages.list(chat.id).find((m) => m.seq === seq)!;
  assert.deepEqual(toView(row).reactions, { assistant: '👍', user: '😂' });
  store.messages.setReaction(chat.id, seq, 'assistant', null);
  assert.deepEqual(toView(store.messages.list(chat.id).find((m) => m.seq === seq)!).reactions, { user: '😂' });
});

test('a reply note round-trips, and finds the message it quotes', () => {
  const ref = { seq: 4, to: 'assistant' as const, quote: quoteOf('The "new" one is out:\n  https://example.com') };
  assert.deepEqual(splitReplyNote(`${replyNote(ref)}Nice, order it`), { text: 'Nice, order it', reply: { ...ref, quote: 'The \'new\' one is out: https://example.com' } });
  assert.deepEqual(splitReplyNote('no note [Reply to x]'), { text: 'no note [Reply to x]', reply: null });
  assert.equal(quoteOf('x'.repeat(400)).length, 160);

  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' }, null);
  store.messages.add(chat.id, { role: 'user', content: 'q' });
  store.messages.add(chat.id, { role: 'assistant', content: 'draft', tool_calls: undefined });
  store.messages.add(chat.id, { role: 'assistant', content: 'the reply' });
  store.messages.add(chat.id, { role: 'user', content: 'next' });
  store.messages.add(chat.id, { role: 'assistant', content: 'later' });
  assert.equal(store.messages.turnText(chat.id, 0, true), 'the reply', 'the last thing said before the next question');
  assert.equal(store.messages.turnText(chat.id, 0, false), 'q');
  assert.equal(store.messages.turnText(chat.id, 3, true), 'later');
});

test('only a draft that reads like a report gets a reply pass', () => {
  assert.equal(needsReply('Sure!', false), false);
  assert.equal(needsReply('Sure!', true), false, 'a short text after a memory recall is already the message');
  assert.equal(needsReply('Found it:\n\n- one\n- two', true), true);
  assert.equal(needsReply('y'.repeat(450), true), true);
  assert.equal(needsReply('y'.repeat(450), false), false);
  assert.equal(needsReply('x'.repeat(700), false), true);
  assert.equal(needsReply(NOTHING_TODAY, true), false);
  assert.equal(isNothingToday(' NOTHING_TODAY. '), true);
  assert.equal(isNothingToday('Nothing today, sorry'), false);
});

test('the transcript folds the work into the activity and shows the reply, live and reopened alike', () => {
  const live = createModel();
  for (const ev of [
    { type: EVENT.USER, content: 'any news on the camera?', seq: 0 },
    { type: EVENT.TOOL_CALL, id: 'c1', name: 'tinysearch__search', args: { query: 'camera' } },
    { type: EVENT.TOOL_RESULT, id: 'c1', result: 'results' },
    { type: EVENT.TEXT, delta: 'Long draft with every detail.' },
    { type: EVENT.REPLY },
    { type: EVENT.TEXT, delta: 'Yes! It ships Friday.' },
    { type: EVENT.REACTION, seq: 0, by: 'assistant', emoji: '🔥' }
  ]) applyEvent(live, ev as any, 1);
  finishTurn(live, 2);
  const turn = live.items.find((i) => i.kind === 'turn') as any;
  assert.equal(turn.answer, 'Yes! It ships Friday.');
  assert.equal(turn.replied, true, 'the page shows the answer only once it is the message');
  assert.ok(turn.activity.some((e: any) => e.kind === 'note' && e.text === 'Long draft with every detail.'));
  assert.deepEqual((live.items[0] as any).reactions, { assistant: '🔥' });

  const stored: StoredMessage[] = [
    { role: 'user', content: `${replyNote({ seq: 2, to: 'assistant', quote: 'Shall I look?' })}any news on the camera?`, seq: 0, reactions: { assistant: '🔥', user: '❤️' } },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'tinysearch__search', arguments: '{}' } }], seq: 1 },
    { role: 'tool', tool_call_id: 'c1', content: 'results', seq: 2 },
    { role: 'assistant', content: 'Long draft with every detail.', seq: 3 },
    { role: 'assistant', content: 'Yes! It ships Friday.', seq: 4 }
  ];
  const reopened = createModel();
  replay(reopened, stored);
  const user = reopened.items[0] as any;
  assert.equal(user.text, 'any news on the camera?');
  assert.deepEqual(user.reply, { seq: 2, to: 'assistant', quote: 'Shall I look?' });
  assert.deepEqual(user.reactions, { assistant: '🔥', user: '❤️' });
  const t = reopened.items.find((i) => i.kind === 'turn') as any;
  assert.equal(t.answer, 'Yes! It ships Friday.');
  assert.ok(t.activity.some((e: any) => e.kind === 'note' && e.text === 'Long draft with every detail.'));
});

// ---------- end to end ----------

/**
 * The provider. Each request is answered by the first rule that matches its
 * last message; every body is recorded.
 */
function provider() {
  const requests: any[] = [];
  let script: ((body: any) => any) = () => ({ content: 'ok' });
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      if (req.url!.endsWith('/models')) { res.writeHead(404); return res.end(); }
      const body = JSON.parse(raw);
      requests.push(body);
      const delta = script(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  return { srv, requests, setScript: (f: (body: any) => any) => { script = f; } };
}
const call = (id: string, name: string, args: unknown) => ({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const lastIsTool = (body: any) => body.messages.at(-1).role === 'tool';

test('end to end: an assistant turn works, reacts, then texts back; typing waits; a quiet check-in stays quiet', async () => {
  const browser = await startMcpHttpServer({
    setup(server, { calls }) {
      server.registerTool('browser_act', { description: 'Act on the page.', inputSchema: { action: z.string(), target: z.string().optional(), text: z.string().optional() } },
        // A picture of the page rides along for the person, as TinySearch's browser_screenshots sends it.
        async ({ action }) => {
          calls.push({ tool: `browser_act:${action}` });
          return { content: [{ type: 'text', text: `did ${action}` }, { type: 'image', mimeType: 'image/jpeg', data: 'AAAA', annotations: { audience: ['user'] } }] };
        });
    }
  });
  const fake = provider();
  const port = await new Promise<number>((r) => fake.srv.listen(0, '127.0.0.1', () => r((fake.srv.address() as any).port)));
  const dir = mkdtempSync(join(tmpdir(), 'tinywebui-assistant-'));
  const { start } = await import('../server/server.ts');
  const srv = await start({
    port: 0, host: '127.0.0.1', configFile: false, dbPath: join(dir, 'chats.db'),
    mcpServers: { tinysearch: { url: browser.url } },
    // 'off' everywhere else: the assistant's own rule is what makes typing ask.
    config: { authMode: 'local', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm', autoTitle: false, toolApproval: 'off' }
  });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  async function turn(chatId: string | null, message: string, extra: Record<string, unknown> = {}, onEvent?: (ev: any) => Promise<void>) {
    const res = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatId, message, ...extra }) });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const events: any[] = [];
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 2);
        if (!line.startsWith('data:')) continue;
        const ev = JSON.parse(line.slice(5));
        events.push(ev);
        await onEvent?.(ev);
      }
    }
    return events;
  }

  try {
    const tinyOf = async () => (await json('GET', '/api/assistants')).data.assistants.find((a: any) => a.id === 'tiny');
    assert.equal((await tinyOf()).chatId, null, 'looking does not make one');
    const made = await json('POST', '/api/assistants/tiny/thread', { timezone: 'Europe/Vienna' });
    const chatId = made.data.chatId;
    assert.ok(chatId);

    // 1. Work, react, a long draft, then the reply pass.
    fake.setScript((body) => {
      const last = body.messages.at(-1);
      if (last.role === 'user' && last.content === replyInstruction(false)) return { content: 'It ships Friday 🎉' };
      if (lastIsTool(body)) return body.messages.filter((m: any) => m.role === 'tool').length === 1
        ? call('c2', 'react', { emoji: '🔥' })
        : { content: '## The camera\n\n- ships Friday\n- preorders open now\n- here are all the details...' };
      return call('c1', 'tinysearch__browser_act', { action: 'click', target: 'e1' });
    });
    fake.requests.length = 0;
    const events = await turn(chatId, 'any news on the camera?');
    assert.ok(!events.some((e) => e.type === 'approval'), 'clicking runs without asking');
    assert.deepEqual(events.filter((e) => e.type === 'screenshot').map((e) => [e.id, e.mime, e.data]), [['c1', 'image/jpeg', 'AAAA']], 'the page is pictured for the person');
    assert.equal(events.find((e) => e.type === 'tool_result' && e.id === 'c1').result, 'did click', 'and the model gets text alone, no image note');
    assert.deepEqual(browser.calls.map((c: any) => c.tool), ['browser_act:click']);
    assert.ok(events.some((e) => e.type === 'reaction' && e.emoji === '🔥'));
    const replyAt = events.findIndex((e) => e.type === 'reply');
    assert.ok(replyAt > 0, 'the reply starts after the work');
    assert.equal(events.slice(replyAt).filter((e) => e.type === 'text').map((e) => e.delta).join(''), 'It ships Friday 🎉');
    const last = fake.requests.at(-1);
    assert.equal(last.tool_choice, 'none', 'the reply pass is offered no tool');
    assert.deepEqual(last.tools, fake.requests[0].tools, 'same tool block, so the prefix stays cached');
    assert.ok(fake.requests[0].tools.some((t: any) => t.function.name === 'react'), 'react is offered here');
    assert.match(fake.requests[0].messages[0].content, /personal assistant/);

    const opened = (await json('GET', `/api/chats/${chatId}`)).data;
    assert.equal(opened.kind, 'assistant');
    assert.equal(opened.messages.at(-1).content, 'It ships Friday 🎉');
    assert.deepEqual(opened.messages[0].reactions, { assistant: '🔥' });

    // 2. Typing into a page asks the person, even with approvals off elsewhere; a reply carries its note.
    fake.setScript((body) => (lastIsTool(body) ? { content: 'Done.' } : call('c3', 'tinysearch__browser_act', { action: 'type', target: 'e2', text: 'me@x' })));
    const asked: string[] = [];
    await turn(chatId, 'sign me up', { replyTo: { seq: 0, to: 'assistant' } }, async (ev) => {
      if (ev.type === 'approval') { asked.push(ev.name); await json('POST', `/api/chats/${chatId}/approve`, { id: ev.id, decision: 'deny' }); }
    });
    assert.deepEqual(asked, ['tinysearch__browser_act']);
    assert.equal(browser.calls.length, 1, 'the typing was not done');
    const sent = fake.requests.at(-1).messages.findLast((m: any) => m.role === 'user').content;
    assert.equal(fake.requests.at(-1).messages.at(-1).role, 'tool', '"Done." already reads as a message: no second pass to say it again');
    assert.match(sent, /^\[Reply to your \(the assistant's\) message #0: "It ships Friday 🎉"\]\n\nsign me up$/);

    // 3. The person reacts to an answer.
    assert.equal((await json('POST', `/api/chats/${chatId}/reactions`, { seq: 0, emoji: '❤️' })).status, 200);
    assert.equal((await json('POST', `/api/chats/${chatId}/reactions`, { seq: 0, emoji: '🍕' })).status, 400);
    assert.deepEqual((await json('GET', `/api/chats/${chatId}`)).data.messages[0].reactions, { assistant: '🔥', user: '❤️' });

    // 4. An ordinary chat: no react tool, no reply pass.
    fake.setScript((body) => (lastIsTool(body) ? { content: 'x'.repeat(800) } : call('c4', 'tinysearch__browser_act', { action: 'look' })));
    fake.requests.length = 0;
    await turn(null, 'plain chat');
    assert.equal(fake.requests.length, 2);
    assert.ok(!fake.requests[0].tools.some((t: any) => t.function.name === 'react'));

    // 5. The daily check-in: nothing found is no message and no unread mark.
    const observed = await tinyOf();
    assert.ok(observed.unreadThrough > 0, 'API-only replies are unseen');
    assert.equal((await json('POST', `/api/chats/${chatId}/read`, { through: observed.unreadThrough })).status, 200);
    const [daily] = (await json('GET', '/api/automations')).data.automations;
    assert.equal(daily.name, 'Daily check-in');
    fake.setScript(() => ({ content: NOTHING_TODAY }));
    const run = (await json('POST', `/api/automations/${daily.id}/trigger`)).data.run;
    const deadline = Date.now() + 20_000;
    for (;;) {
      const r = (await json('GET', `/api/automations/${daily.id}/runs`)).data.runs.find((x: any) => x.id === run.runId);
      if (r?.status === 'completed') break;
      assert.ok(Date.now() < deadline && r?.status !== 'failed', JSON.stringify(r));
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.equal((await tinyOf()).unread, false);

    // 6. Settings, driven as a script would: its own persona and model, no rewrite, dashes left alone.
    assert.equal((await json('POST', '/api/config', {
      assistantPrompt: 'You are Tiny, a pirate.', assistantReplyPass: false, assistantNoEmDashes: false, assistantModel: 'tiny-model'
    })).status, 200);
    fake.setScript((body) => (lastIsTool(body) ? { content: '## Report\n\n- one — two' } : call('c5', 'tinysearch__browser_act', { action: 'look' })));
    fake.requests.length = 0;
    await turn(chatId, 'any news?');
    assert.match(fake.requests[0].messages[0].content, /You are Tiny, a pirate\./);
    assert.doesNotMatch(fake.requests[0].messages[0].content, /warm, direct and brief/, 'the built-in persona gives way');
    assert.equal(fake.requests[0].model, 'tiny-model');
    assert.equal((await json('GET', `/api/auth/me?chat=${chatId}`)).data.model, 'm', 'the assistant\'s model is not kept as the thread\'s own');
    assert.equal(fake.requests.length, 2, 'no reply pass');
    assert.equal((await json('GET', `/api/chats/${chatId}`)).data.messages.at(-1).content, '## Report\n\n- one — two');
    assert.equal((await json('POST', '/api/config', { assistantCheckIn: '25:00' })).status, 400, 'a check-in time is HH:MM');

    // 7. Turned off: hidden, not made, and nothing runs in it; on again, it is all still there.
    assert.equal((await json('POST', '/api/config', { assistantEnabled: false })).status, 200);
    assert.deepEqual((await json('GET', '/api/assistants')).data, { enabled: false, canShare: true, assistants: [] });
    assert.equal((await json('POST', '/api/config', { assistantEnabled: true })).status, 200);
    assert.equal((await tinyOf()).model, 'tiny-model', 'the page learns the fixed model, to hide the picker');
    assert.equal((await json('POST', '/api/config', { assistantEnabled: false })).status, 200);
    assert.equal((await json('POST', '/api/assistants/tiny/thread', {})).status, 403);
    const refused = await turn(chatId, 'hello?');
    assert.ok(refused.some((e) => e.type === 'error' && /turned off/.test(e.error)), JSON.stringify(refused));
    assert.equal((await json('POST', '/api/config', { assistantEnabled: true })).status, 200);
    assert.equal((await tinyOf()).chatId, chatId);
  } finally {
    await srv.shutdown(); fake.srv.close(); await browser.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the browser card tells what the browser did, from the steps alone', () => {
  const m = createModel();
  const snap = '- Page URL: https://www.example.com/\n- Page Title: Example\n\n### Snapshot\n- link "Sign in" [ref=e12]\n- button [ref=e13]';
  for (const ev of [
    { type: EVENT.USER, content: 'look', seq: 0 },
    { type: EVENT.TOOL_CALL, id: 'b1', name: 'tinysearch__browser_navigate', args: { url: 'https://www.example.com/' } },
    { type: EVENT.TOOL_RESULT, id: 'b1', result: snap },
    { type: EVENT.TOOL_CALL, id: 'b2', name: 'tinysearch__browser_act', args: { action: 'click', target: 'e12' } },
    { type: EVENT.TOOL_RESULT, id: 'b2', result: '- Page URL: https://www.example.com/login\n- Page Title: Sign in' },
    { type: EVENT.TOOL_CALL, id: 'b3', name: 'tinysearch__browser_act', args: { action: 'look', find: 'price' } }
  ]) applyEvent(m, ev as any, 1);
  const turn = m.items.find((i) => i.kind === 'turn') as any;
  let view = browserView(turn);
  assert.deepEqual(view.steps.map((s) => s.text), ['Opening example.com', 'Clicking link “Sign in”', 'Looking for “price”']);
  assert.equal(view.running, true);
  assert.deepEqual(view.pages.map((p) => p.title), ['Example', 'Sign in']);
  applyEvent(m, { type: EVENT.TOOL_RESULT, id: 'b3', result: 'Error: gone' } as any, 2);
  finishTurn(m, 3);
  view = browserView(turn);
  assert.equal(view.running, false);
  assert.equal(view.steps[2]!.failed, true);
  assert.equal(webUrl('javascript:alert(1)'), null, 'only web pages become links');

  const r = createModel();
  for (const ev of [
    { type: EVENT.USER, content: 'read', seq: 0 },
    { type: EVENT.TOOL_CALL, id: 's1', name: 'tinysearch__scrape_urls', args: { items: [{ url: 'https://example.com' }, { url: 'https://a.org/x' }] } },
    { type: EVENT.TOOL_RESULT, id: 's1', result: '<url_grounded_answers>...' }
  ]) applyEvent(r, ev as any, 1);
  const read = browserView(r.items.find((i) => i.kind === 'turn') as any);
  assert.deepEqual(read.steps.map((s) => s.text), ['Reading example.com, a.org']);
  assert.deepEqual(read.pages.map((p) => p.url), ['https://example.com/', 'https://a.org/x']);
  assert.deepEqual(read.searches, []);

  // What it searched for is listed with the sources, each query once; a failed search is not.
  const q = createModel();
  for (const ev of [
    { type: EVENT.USER, content: 'find', seq: 0 },
    { type: EVENT.TOOL_CALL, id: 'q1', name: 'tinysearch__search', args: { items: [{ query: 'telex hírek' }, { query: ' ' }] } },
    { type: EVENT.TOOL_RESULT, id: 'q1', result: '<results>...' },
    { type: EVENT.TOOL_CALL, id: 'q2', name: 'tinysearch__search', args: { items: [{ query: 'telex hírek' }, { query: 'pásztor erzsi' }] } },
    { type: EVENT.TOOL_RESULT, id: 'q2', result: '<results>...' },
    { type: EVENT.TOOL_CALL, id: 'q3', name: 'tinysearch__search', args: { items: [{ query: 'failed one' }] } },
    { type: EVENT.TOOL_RESULT, id: 'q3', result: 'Error: backend down', error: true }
  ]) applyEvent(q, ev as any, 1);
  const searched = browserView(q.items.find((i) => i.kind === 'turn') as any);
  assert.deepEqual(searched.searches, ['telex hírek', 'pásztor erzsi']);
  assert.deepEqual(searched.steps, [], 'a search is not a browser step');
});

test('the sources under a reply: the pages read, then what the searches found, each once', () => {
  const m = createModel();
  const scraped = `<url_grounded_answers today="x"><pages>
<page index="1" status="ok">
<question>
q
</question>
<title>
Tom &amp; Jerry
</title>
<url>
https://www.example.com/final
</url>
</page>
<page index="2" status="error">
<url>
https://broken.org/
</url>
</page>
</pages></url_grounded_answers>`;
  const found = `<search_results>
<item index="1" status="ok">
<query>
q
</query>
<results>
<result index="1">
<title>
Again
</title>
<url>
https://www.example.com/final
</url>
<search_preview>
p
</search_preview>
</result>
<result index="2">
<title>
Other
</title>
<url>
https://news.example.org/a?b=1&amp;c=2
</url>
<search_preview>
p
</search_preview>
</result>
</results>
</item>
</search_results>`;
  for (const ev of [
    { type: EVENT.USER, content: 'find', seq: 0 },
    { type: EVENT.TOOL_CALL, id: 's', name: 'tinysearch__search', args: { items: [{ query: 'q' }] } },
    { type: EVENT.TOOL_RESULT, id: 's', result: found },
    { type: EVENT.TOOL_CALL, id: 'r', name: 'tinysearch__scrape_urls', args: { items: [{ url: 'https://example.com/start' }, { url: 'https://broken.org/' }] } },
    { type: EVENT.TOOL_RESULT, id: 'r', result: scraped }
  ]) applyEvent(m, ev as any, 1);
  const turn = m.items.find((i) => i.kind === 'turn') as any;
  const { read, found: hits } = sourcesOf(turn);
  assert.deepEqual(read, [{ url: 'https://www.example.com/final', title: 'Tom & Jerry', host: 'example.com' }], 'where the page ended up, with its title');
  assert.deepEqual(hits, [{ url: 'https://news.example.org/a?b=1&c=2', title: 'Other', host: 'news.example.org' }], 'a hit already read is not repeated');
  assert.equal(siteOf('https://WWW.Example.com:8080/x'), 'example.com', 'the host icons are kept under');
});

test('Tiny acts out what the turn is doing', () => {
  const m = createModel();
  const cur = () => m.cur;
  applyEvent(m, { type: EVENT.USER, content: 'hi', seq: 0 } as any, 1);
  applyEvent(m, { type: EVENT.REASONING, delta: 'hm' } as any, 1);
  assert.equal(moodOf(cur(), true), 'thinking');
  applyEvent(m, { type: EVENT.TOOL_CALL, id: 'b', name: 'tinysearch__browser_navigate', args: { url: 'https://a.org' } } as any, 1);
  assert.equal(moodOf(cur(), true), 'browsing');
  applyEvent(m, { type: EVENT.TOOL_RESULT, id: 'b', result: 'ok' } as any, 1);
  applyEvent(m, { type: EVENT.TOOL_CALL, id: 'c', name: 'tinycontext__recall', args: {} } as any, 1);
  assert.equal(moodOf(cur(), true), 'working');
  applyEvent(m, { type: EVENT.TOOL_RESULT, id: 'c', result: 'ok' } as any, 1);
  applyEvent(m, { type: EVENT.TEXT, delta: 'Hey!' } as any, 1);
  assert.equal(moodOf(cur(), true), 'writing');
  assert.equal(moodOf(cur(), false), 'idle');
});

test('Tiny writes no em dashes, streamed or stored', () => {
  assert.equal(noEmDash('Not much — just here.'), 'Not much, just here.');
  assert.equal(noEmDash('a—b'), 'a, b');
  assert.equal(noEmDash('Title\n— IANA says so'), 'Title\nIANA says so');
  assert.equal(noEmDash('— first'), 'first');
  assert.equal(noEmDash('trailing —\nnext —'), 'trailing\nnext');
  assert.equal(noEmDash('a – b (en dash stays)'), 'a – b (en dash stays)');
  // Any way the text is cut into deltas, the stream adds up to the same.
  const text = 'Not much — just here.\n— Also: a—b, and a dash at the end —';
  for (const size of [1, 2, 3, 5, 8, 100]) {
    const f = emDashFilter();
    let out = '';
    for (let i = 0; i < text.length; i += size) out += f.push(text.slice(i, i + size));
    out += f.flush();
    assert.equal(out, noEmDash(text), `deltas of ${size}`);
  }
});

test('a messenger knows when each message was sent, and which day it was', () => {
  const sent = Date.UTC(2026, 11, 1, 9, 30);
  const answered = sent + 40_000;
  const reopened = createModel();
  replay(reopened, [
    { role: 'user', content: 'hi', seq: 0, at: sent },
    { role: 'assistant', content: 'Hey!', seq: 1, at: answered }
  ]);
  assert.equal((reopened.items[0] as any).at, sent);
  assert.equal((reopened.items.find((i) => i.kind === 'turn') as any).answeredAt, answered);

  const live = createModel();
  applyEvent(live, { type: EVENT.USER, content: 'hi', seq: 0 } as any, 5);
  applyEvent(live, { type: EVENT.TEXT, delta: 'Hey!' } as any, 6);
  finishTurn(live, 7);
  assert.equal((live.items[0] as any).at, 5, 'a live message was sent now');
  assert.equal((live.items.find((i) => i.kind === 'turn') as any).answeredAt, 7);

  const now = new Date(2026, 11, 8, 15, 0).getTime();
  assert.equal(dayLabel(new Date(2026, 11, 8, 1, 0).getTime(), now), 'Today');
  assert.equal(dayLabel(new Date(2026, 11, 7, 23, 59).getTime(), now), 'Yesterday');
  assert.equal(dayLabel(new Date(2026, 11, 4, 12, 0).getTime(), now), new Intl.DateTimeFormat(undefined, { weekday: 'long' }).format(new Date(2026, 11, 4, 12, 0)));
  assert.notEqual(dayLabel(new Date(2026, 10, 20).getTime(), now), 'Thursday', 'past a week it is a date');
  assert.match(dayLabel(new Date(2025, 5, 1).getTime(), now), /2025/, 'another year says so');
  assert.equal(dayKey(new Date(2026, 11, 8, 0, 1).getTime()), dayKey(new Date(2026, 11, 8, 23, 59).getTime()));
});
