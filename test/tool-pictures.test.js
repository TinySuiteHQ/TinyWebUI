// Pictures tools make: the person's copy to the page, the model's to the end
// of its next request only (never into the history, so never into the
// cache), and nothing at all to a model that doesn't take pictures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import { Store } from '../server/store/index.ts';
import { runChat } from '../server/chat/llm.ts';
import { runAgentLoop, MAX_PICTURES } from '../server/harness/agent.ts';
import { buildBody, PICTURE_TAIL_TEXT } from '../server/harness/provider.ts';
import { McpHub, PICTURE_NOTE } from '../server/mcp.ts';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const shot = (audience) => ({ type: 'image', mimeType: 'image/png', data: PNG, ...(audience ? { annotations: { audience } } : {}) });
const imageParts = (body) => body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === 'image_url');

/* ---------- 1. each picture goes where its audience says ---------- */

test('a picture goes to the person, the model, or both, by its audience', async () => {
  const hub = new McpHub({ search: { command: 'x' } });
  const person = [];
  const model = [];
  const client = { callTool: async () => ({ content: [
    { type: 'text', text: 'page text' },
    shot(['user']), shot(['user', 'assistant']), shot(null), shot(['assistant'])
  ] }) };
  const text = await hub.callOnce(client, { server: 'search', tool: 'act' }, 'search__act', {},
    { onImage: (i) => person.push(i), onModelImage: (i) => model.push(i) });

  assert.equal(person.length, 3, 'user, user+assistant and unmarked reach the page');
  assert.equal(model.length, 2, 'the model gets at most two pictures from one call');
  // Every picture for the model leaves the same line, even past the cap: the
  // text never depends on which model reads it or how many it was shown.
  assert.equal(text, ['page text', PICTURE_NOTE, PICTURE_NOTE, PICTURE_NOTE].join('\n'));
  assert.ok(!text.includes('omitted'));
});

test('a picture that is not a safe image reaches nobody, and a person-only one leaves no text', async () => {
  const hub = new McpHub({ search: { command: 'x' } });
  const seen = [];
  const sink = { onImage: (i) => seen.push(i), onModelImage: (i) => seen.push(i) };
  const svg = { type: 'image', mimeType: 'image/svg+xml', data: PNG };
  const text = await hub.callOnce({ callTool: async () => ({ content: [svg, shot(['user'])] }) },
    { server: 'search', tool: 'act' }, 'search__act', {}, sink);
  assert.equal(seen.length, 1, 'only the png, and only for the person');
  assert.equal(text, PICTURE_NOTE, 'the svg was for the model too: it leaves the line, not the picture');
});

/* ---------- 2. the loop keeps only the newest pictures ---------- */

const call = (id) => ({ id, type: 'function', function: { name: 'act', arguments: '{}' } });

test('each request carries the newest pictures; a batch without any keeps the last ones', async () => {
  const pics = { a: [{ mime: 'image/png', data: 'A' }], c: [{ mime: 'image/png', data: 'C' }] };
  const asked = [];
  const replies = [
    { role: 'assistant', content: null, tool_calls: [call('a')] },
    { role: 'assistant', content: null, tool_calls: [call('b')] },
    { role: 'assistant', content: null, tool_calls: [call('c')] },
    { role: 'assistant', content: 'done' }
  ];
  await runAgentLoop({
    messages: [{ role: 'user', content: 'go' }], maxRounds: 5,
    runtime: {
      streamTurn: async ({ pictures, messages }) => {
        asked.push(pictures.map((p) => p.data).join());
        assert.ok(messages.every((m) => typeof m.content !== 'object' || m.content === null), 'pictures never join the history');
        return structuredClone(replies[asked.length - 1]);
      },
      executeToolBatch: async (calls) => calls.map((c) => {
        const m = { role: 'tool', tool_call_id: c.id, content: 'r' };
        return { wire: m, message: m, ...(pics[c.id] ? { pictures: pics[c.id] } : {}) };
      })
    }
  });
  assert.deepEqual(asked, ['', 'A', 'A', 'C']);
});

test('a batch with many pictures sends only the newest few', async () => {
  const many = Array.from({ length: 7 }, (_, i) => ({ mime: 'image/png', data: String(i) }));
  const asked = [];
  await runAgentLoop({
    messages: [], maxRounds: 3,
    runtime: {
      streamTurn: async ({ pictures }) => {
        asked.push(pictures.map((p) => p.data));
        return asked.length === 1 ? { role: 'assistant', content: null, tool_calls: [call('x')] } : { role: 'assistant', content: 'ok' };
      },
      executeToolBatch: async (calls) => calls.map((c) => {
        const m = { role: 'tool', tool_call_id: c.id, content: 'r' };
        return { wire: m, message: m, pictures: many };
      })
    }
  });
  assert.equal(asked[1].length, MAX_PICTURES);
  assert.equal(asked[1].at(-1), '6');
});

/* ---------- 3. the tail is last, and never in the cached prefix ---------- */

const CLAUDE = { cache: true, model: 'anthropic/claude-sonnet-5', systemPrompt: 'sys', cacheTtl: '5m' };
const pic = (data) => ({ mime: 'image/png', data });

test('the tail is the last message, after the cache breakpoint, and the prefix before it never changes', () => {
  const round1 = [
    { role: 'user', content: 'open the page' },
    { role: 'assistant', content: null, tool_calls: [call('a')] },
    { role: 'tool', tool_call_id: 'a', content: `page one\n${PICTURE_NOTE}` }
  ];
  const round2 = [...round1,
    { role: 'assistant', content: 'Clicking.', tool_calls: [call('b')] },
    { role: 'tool', tool_call_id: 'b', content: `page two\n${PICTURE_NOTE}` }];
  const plan = (turn, pictures) => ({ turn, tools: [], lastCall: false, epochIndex: -1, pictures });

  const one = buildBody(CLAUDE, plan(round1, [pic('ONE')]), new Set());
  const two = buildBody(CLAUDE, plan(round2, [pic('TWO')]), new Set());
  for (const body of [one, two]) {
    const tail = body.messages.at(-1);
    assert.equal(tail.role, 'user');
    assert.equal(tail.content[0].text, PICTURE_TAIL_TEXT);
    assert.ok(tail.content.every((p) => !p.cache_control), 'the tail is never written to the cache');
    assert.equal(imageParts(body).length, 1, 'only the newest picture is sent');
  }
  // Everything round one sent before its tail is the start of round two:
  // dropping the old picture changed nothing a cache holds.
  // The rolling marker itself moves forward each round (prefix matching ignores
  // it), so the text is what has to stay the same.
  const before = (body) => body.messages.slice(0, -1).map((m) => ({ ...m, content: typeof m.content === 'string' ? m.content : m.content?.map((p) => p.text).join('') }));
  const prefix = before(one);
  assert.deepEqual(before(two).slice(0, prefix.length), prefix);
  assert.equal(imageParts(two)[0].image_url.url, `data:image/png;base64,TWO`);
});

test('a model that does not take pictures, or refused them, gets no tail', () => {
  const plan = { turn: [{ role: 'user', content: 'hi' }], tools: [], lastCall: false, epochIndex: -1, pictures: [pic('X')] };
  assert.equal(imageParts(buildBody({ ...CLAUDE, images: false }, plan, new Set())).length, 0);
  assert.equal(imageParts(buildBody(CLAUDE, plan, new Set(['pictures']))).length, 0);
  assert.equal(buildBody(CLAUDE, { ...plan, pictures: [] }, new Set()).messages.length, 2, 'no pictures, no tail');
});

/* ---------- 4. a whole turn, against a scripted provider ---------- */

/** Plays back one reply per request; `refuse` answers 400 to any request carrying an image. */
async function provider(replies, { refuse = false } = {}) {
  const seen = [];
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      seen.push(body);
      if (refuse && imageParts(body).length) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'image input is not supported by this model' } }));
      }
      const answered = seen.filter((b) => !(refuse && imageParts(b).length)).length;
      const reply = replies[Math.min(answered - 1, replies.length - 1)];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = reply.call
        ? { tool_calls: [{ index: 0, id: `c${seen.length}`, type: 'function', function: { name: 'act', arguments: '{}' } }] }
        : { content: reply.text };
      res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 10 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  const port = await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
  return { seen, baseUrl: `http://127.0.0.1:${port}/v1`, close: () => srv.close() };
}

/** A tool that shows the model a picture of the page, as TinySearch's browser does. */
const browserHub = () => ({
  instructionsBlock: () => '',
  call: async (name, args, ctx) => {
    ctx.onModelImage?.({ mime: 'image/png', data: PNG });
    return `the page\n${PICTURE_NOTE}`;
  }
});
const TOOLS = [{ type: 'function', function: { name: 'act', description: '', parameters: { type: 'object', properties: {} } } }];

async function turn({ store, chatId, baseUrl, cfg = {}, events = [] }) {
  await runChat({
    cfg: { baseUrl, apiKey: 'k', model: 'm', systemPrompt: 'sys', maxToolRounds: 4, ...cfg },
    chatId, store, tools: TOOLS, hub: browserHub(), emit: (e) => events.push(e), signal: new AbortController().signal
  });
  return events;
}

test('the model sees the picture on its next request, and the next turn starts without it', async () => {
  const p = await provider([{ call: true }, { text: 'It shows a login form.' }, { text: 'Sure.' }]);
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  try {
    store.messages.add(chat.id, { role: 'user', content: 'what is on the page?' });
    await turn({ store, chatId: chat.id, baseUrl: p.baseUrl });
    store.messages.add(chat.id, { role: 'user', content: 'thanks' });
    await turn({ store, chatId: chat.id, baseUrl: p.baseUrl });
  } finally { p.close(); }

  assert.equal(imageParts(p.seen[0]).length, 0);
  assert.equal(imageParts(p.seen[1]).length, 1, 'the request after the call carries the picture');
  assert.equal(p.seen[1].messages.at(-1).content[0].text, PICTURE_TAIL_TEXT);
  assert.equal(imageParts(p.seen[2]).length, 0, 'a new turn starts without it');
  const rows = store.messages.list(chat.id);
  assert.ok(rows.every((r) => !r.images_json), 'nothing of the picture is stored');
  assert.ok(rows.find((r) => r.role === 'tool').content.includes(PICTURE_NOTE));
});

test('a model whose entry takes no pictures is never sent one', async () => {
  const p = await provider([{ call: true }, { text: 'done' }]);
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  store.messages.add(chat.id, { role: 'user', content: 'go' });
  try { await turn({ store, chatId: chat.id, baseUrl: p.baseUrl, cfg: { images: false } }); }
  finally { p.close(); }
  assert.equal(p.seen.length, 2);
  assert.ok(p.seen.every((b) => imageParts(b).length === 0));
});

test('a model that refuses pictures anyway answers without them, after one notice', async () => {
  const p = await provider([{ call: true }, { call: true }, { text: 'done' }], { refuse: true });
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 't' });
  store.messages.add(chat.id, { role: 'user', content: 'go' });
  let events;
  try { events = await turn({ store, chatId: chat.id, baseUrl: p.baseUrl }); }
  finally { p.close(); }
  const notices = events.filter((e) => e.type === 'notice' && /pictures/.test(e.text));
  assert.equal(notices.length, 1, 'said once, and the rest of the run sends none');
  assert.equal(p.seen.filter((b) => imageParts(b).length).length, 1, 'only the refused request had a picture');
  assert.equal(events.at(-1).type, 'done');
  assert.ok(!events.some((e) => e.type === 'error'));
});

/* ---------- 5. site icons from a server the admin trusts ---------- */

test('a server marked siteIcons may set icons; the flag must be a boolean', async () => {
  const got = [];
  const hub = new McpHub({ own: { url: 'http://search:8000/mcp', siteIcons: true }, other: { url: 'http://x:8000/mcp' } },
    { onSiteIcons: (icons) => got.push(icons) });
  const client = { callTool: async () => ({
    content: [{ type: 'text', text: 'ok' }],
    _meta: { 'tinysearch/site_icons': { 'example.com': { mimeType: 'image/png', data: PNG } } }
  }) };
  for (const server of ['own', 'other']) await hub.callOnce(client, { server, tool: 'search' }, `${server}__search`, {});
  assert.equal(got.length, 1, 'only the trusted one');
  assert.match(hub.problems('own', { url: 'http://x/mcp', siteIcons: 'yes' }).join(), /siteIcons must be true or false/);
  assert.deepEqual(hub.problems('own', { url: 'http://x/mcp', siteIcons: true }), []);
});
