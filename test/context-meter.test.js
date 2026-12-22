// The composer's context meter: the model's window as each kind of endpoint
// reports it (or as its setting says), and the next request weighed part by
// part, the way a turn would build it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { windowOf, detectContextWindow, knownContextWindow, forgetContextWindows } from '../server/harness/model_info.ts';
import { contextParts } from '../server/chat/context.ts';
import { modelProblems } from '../server/config/models.ts';
import { calibration, fitToWindow } from '../server/chat/compact.ts';

/** A fetch that answers from a table of URL -> JSON body; anything else is a 404. */
const fakeFetch = (routes, asked = []) => async (url) => {
  asked.push(url);
  const body = routes[url];
  return body === undefined
    ? new Response('no', { status: 404 })
    : new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
};
const ep = { baseUrl: 'http://box:8000/v1', apiKey: '' };

test('a listing row says its window by whichever name its runtime uses', () => {
  assert.equal(windowOf({ id: 'm', max_model_len: 32768 }), 32768, 'vLLM');
  assert.equal(windowOf({ id: 'm', context_length: 200000, top_provider: { context_length: 100000 } }), 200000, 'OpenRouter');
  assert.equal(windowOf({ id: 'm', top_provider: { context_length: 100000 } }), 100000);
  assert.equal(windowOf({ id: 'm', context_window: 131072 }), 131072, 'Groq');
  assert.equal(windowOf({ id: 'm', max_context_length: 32768, loaded_context_length: 8192 }), 8192, 'LM Studio: what it is loaded with');
  assert.equal(windowOf({ id: 'm', meta: { n_ctx_train: 131072 } }), null, 'llama.cpp training length is not the served one');
  assert.equal(windowOf({ id: 'm', context_length: 'big' }), null);
  assert.equal(windowOf(null), null);
});

test('detection reads the listing, and each local runtime its own endpoint', async () => {
  forgetContextWindows();
  assert.equal(await detectContextWindow(ep, 'qwen', { fetchImpl: fakeFetch({
    'http://box:8000/v1/models': { data: [{ id: 'other', max_model_len: 4096 }, { id: 'qwen', max_model_len: 65536 }] }
  }) }), 65536, 'vLLM');

  forgetContextWindows();
  assert.equal(await detectContextWindow(ep, 'anything', { fetchImpl: fakeFetch({
    'http://box:8000/v1/models': { data: [{ id: 'model.gguf', owned_by: 'llamacpp', meta: { n_ctx_train: 131072 } }] },
    'http://box:8000/props': { default_generation_settings: { n_ctx: 16384 } }
  }) }), 16384, 'llama.cpp: the size it was started with, under any model name');

  forgetContextWindows();
  assert.equal(await detectContextWindow(ep, 'qwen3-8b', { fetchImpl: fakeFetch({
    'http://box:8000/v1/models': { data: [{ id: 'qwen3-8b', owned_by: 'organization_owner' }, { id: 'x', owned_by: 'organization_owner' }] },
    'http://box:8000/api/v0/models/qwen3-8b': { id: 'qwen3-8b', state: 'loaded', loaded_context_length: 12000, max_context_length: 40960 }
  }) }), 12000, 'LM Studio');

  forgetContextWindows();
  assert.equal(await detectContextWindow(ep, 'llama3', { fetchImpl: fakeFetch({
    'http://box:8000/v1/models': { data: [{ id: 'llama3', owned_by: 'library' }, { id: 'x', owned_by: 'library' }] },
    'http://box:8000/api/ps': { models: [{ name: 'llama3:latest', model: 'llama3:latest', context_length: 8192 }] }
  }) }), 8192, 'Ollama: a loaded model');

  forgetContextWindows();
  assert.equal(await detectContextWindow(ep, 'gpt', { fetchImpl: fakeFetch({
    'http://box:8000/v1/models': { data: [{ id: 'gpt' }, { id: 'other' }] }
  }) }), null, 'a plain OpenAI listing says nothing');

  forgetContextWindows();
  assert.equal(await detectContextWindow(ep, 'gpt', { fetchImpl: async () => { throw new Error('down'); } }), null, 'unreachable is unknown, not an error');
});

test('an answer is remembered per endpoint and model', async () => {
  forgetContextWindows();
  const asked = [];
  const f = fakeFetch({ 'http://box:8000/v1/models': { data: [{ id: 'a', max_model_len: 1000 }, { id: 'b', max_model_len: 2000 }] } }, asked);
  assert.equal(await detectContextWindow(ep, 'a', { fetchImpl: f }), 1000);
  assert.equal(await detectContextWindow(ep, 'a', { fetchImpl: f }), 1000);
  assert.equal(asked.length, 1);
  assert.equal(await detectContextWindow(ep, 'b', { fetchImpl: f }), 2000);
  assert.equal(asked.length, 2);
});

test('a turn keeps the last window found while it is asked again, and through a miss', async (t) => {
  forgetContextWindows();
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const f = fakeFetch({ 'http://box:8000/v1/models': { data: [{ id: 'a', max_model_len: 1000 }] } });
  assert.equal(await detectContextWindow(ep, 'a', { fetchImpl: f }), 1000);
  t.mock.timers.tick(11 * 60_000);
  let release;
  const slow = () => new Promise((_, reject) => { release = () => reject(new Error('timed out')); });
  const again = detectContextWindow(ep, 'a', { fetchImpl: slow });
  assert.equal(knownContextWindow(ep, 'a'), 1000, 'while asked again');
  release();
  assert.equal(await again, 1000, 'the meter keeps the last good answer');
  assert.equal(knownContextWindow(ep, 'a'), 1000, 'and so does a turn');
});

test('buckets group into the conversation, the system prompt and each server\'s tools', () => {
  const parts = contextParts([
    { category: 'harness', tokens: 300, source: 'estimated' },
    { category: 'operator', tokens: 100, source: 'estimated' },
    { category: 'user_messages', tokens: 50, source: 'estimated' },
    { category: 'assistant_history', tokens: 70, source: 'estimated' },
    { category: 'tool_history', tokens: 5, source: 'estimated' },
    { category: 'tool_results', tokens: 900, source: 'estimated' },
    { category: 'tool_schemas', tokens: 200, source: 'estimated', capability: 'built-ins' },
    { category: 'tool_schemas', tokens: 1200, source: 'estimated', capability: 'browser' },
    { category: 'checkpoint', tokens: 0, source: 'estimated' }
  ], 2);
  assert.deepEqual(parts, [
    { kind: 'messages', server: null, tokens: 250 },
    { kind: 'results', server: null, tokens: 1800 },
    { kind: 'system', server: null, tokens: 800 },
    { kind: 'tools', server: 'browser', tokens: 2400 },
    { kind: 'tools', server: null, tokens: 400 }
  ]);
});

test('the estimate is scaled by the newest round the provider counted, within reason', () => {
  const round = (total, estimated) => ({ role: 'assistant', usage_json: JSON.stringify({ attribution: {
    version: 1, input: { total, source: 'provider', buckets: [{ category: 'user_messages', tokens: estimated }, { category: 'provider_delta', tokens: total - estimated }] }
  } }) });
  assert.equal(calibration([round(1500, 1000)]), 1.5);
  assert.equal(calibration([round(1500, 1000), { role: 'user', usage_json: null }, round(1100, 1000)]), 1.1, 'the newest');
  assert.equal(calibration([round(9, 1000)]), null, 'far off is another request, not another tokenizer');
  assert.equal(calibration([{ role: 'assistant', usage_json: '{not json' }]), null);
  assert.equal(calibration([]), null);
  const damaged = round(1000, 1000);
  damaged.usage_json = damaged.usage_json.replace(/"buckets":\[/, '"buckets":[null,');
  assert.equal(calibration([damaged]), null, 'a damaged bucket cannot break the turn');
  assert.equal(calibration([{ ...round(1500, 1000), model: 'old' }], 'new'), null);
});

test('the history limits fit under a known window, and only ever come down', () => {
  const set = { threshold: 60000, maxHistory: 100000, maxTokens: null };
  assert.deepEqual(fitToWindow(set, { window: null, overhead: 5000 }), { threshold: 60000, maxHistory: 100000 }, 'unknown: the settings');
  // 65536 less 5% margin (62259), less 5000 overhead, less 8192 for the reply: 49067.
  assert.deepEqual(fitToWindow(set, { window: 65536, overhead: 5000 }), { maxHistory: 49067, threshold: 36800 });
  assert.deepEqual(fitToWindow(set, { window: 1000000, overhead: 5000 }), { threshold: 60000, maxHistory: 100000 }, 'a big window leaves smaller settings alone');
  assert.deepEqual(fitToWindow({ ...set, maxTokens: 2000 }, { window: 65536, overhead: 5000 }).maxHistory, 55259, 'the reply room is the max output when set');
  assert.equal(fitToWindow({ ...set, maxTokens: 6000 }, { window: 8192, overhead: 500 }).maxHistory, 1282);
  assert.deepEqual(fitToWindow({ threshold: 0, maxHistory: 0, maxTokens: null }, { window: 65536, overhead: 5000 }), { threshold: 0, maxHistory: 49067 },
    'compaction off stays off; never trimming yields to the window');
});

/* ---------- the route, against a fake vLLM ---------- */

const fake = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'fake-model', max_model_len: 32768 }, { id: 'other', max_model_len: 1 }] }));
    }
    // Counts the way a tokenizer near characters/4 would, so the estimate scales by a little.
    const { messages, tools } = JSON.parse(body);
    const prompt = Math.ceil(JSON.stringify([messages, tools]).length / 4);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: prompt, completion_tokens: 1 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});
const port = await new Promise((r) => fake.listen(0, '127.0.0.1', () => r(fake.address().port)));

const dir = mkdtempSync(join(tmpdir(), 'tinywebui-context-'));
const { start } = await import('../server/server.ts');
const srv = await start({
  port: 0, host: '127.0.0.1', configFile: false, mcpServers: {}, dbPath: join(dir, 'chats.db'),
  config: { authMode: 'local', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'fake-model', systemPrompt: 'BASE PROMPT', retrieval: { mode: 'lexical' } }
});
test.after(async () => { await srv.shutdown(); fake.close(); });
const base = `http://127.0.0.1:${srv.address().port}`;
const call = async (path, { method = 'GET', body } = {}) => {
  const res = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => null) };
};
const send = async (chatId, message) => {
  const res = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatId, message }) });
  const text = await res.text();
  return JSON.parse(text.split('data:')[1].split('\n')[0]).id;
};

test('a headless turn starts background model discovery without a context preview', async () => {
  forgetContextWindows();
  await send(null, 'first headless reply');
  assert.equal(knownContextWindow({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k' }, 'fake-model'), 32768);
});

test('discovery separates credentials and does not use a different model’s metadata', async () => {
  forgetContextWindows();
  const baseUrl = 'http://fixture/v1';
  const fetchImpl = fakeFetch({ [baseUrl + '/models']: { data: [{ id: 'm', context_length: 8000 }] } });
  assert.equal(await detectContextWindow({ baseUrl, apiKey: 'one' }, 'm', { fetchImpl }), 8000);
  assert.equal(knownContextWindow({ baseUrl, apiKey: 'two' }, 'm'), null);
  assert.equal(await detectContextWindow({ baseUrl }, 'different', { fetchImpl }), null);
});

test('a new chat weighs its system prompt and tools against the window its endpoint reports', async () => {
  forgetContextWindows();
  const { status, data } = await call('/api/context');
  assert.equal(status, 200);
  assert.equal(data.window, 32768);
  assert.equal(data.windowFrom, 'endpoint');
  assert.equal(data.calibrated, false, 'nothing counted yet');
  assert.ok(data.parts.some((p) => p.kind === 'system' && p.tokens > 0));
  assert.ok(!data.parts.some((p) => p.kind === 'messages'), 'no conversation yet');
  assert.ok(data.parts.some((p) => p.kind === 'tools' && p.server === null), 'the built-in tools');
  assert.equal(data.used, data.parts.reduce((n, p) => n + p.tokens, 0));
});

test("a chat's conversation counts, scaled to the provider's own count", async () => {
  const id = await send(null, 'x'.repeat(4000));
  const { data } = await call(`/api/context?chat=${id}`);
  const messages = data.parts.find((p) => p.kind === 'messages');
  assert.ok(messages && messages.tokens >= 1000, 'the long question is in it');
  assert.equal(data.calibrated, true);
  assert.ok(data.replyReserved > 0 && data.remaining < data.window - data.used);
  assert.equal((await call('/api/context?chat=nope')).status, 404);
});

test("a model's own setting wins over what the endpoint says, and must be a token count", async () => {
  assert.deepEqual(modelProblems({ models: [{ id: 'm1', contextWindow: 8000 }] }), []);
  for (const bad of [0, 1.5, '8000']) {
    assert.match(modelProblems({ models: [{ id: 'm1', contextWindow: bad }] }).join(), /contextWindow must be a whole number of tokens/);
  }
  const own = await start({
    port: 0, host: '127.0.0.1', configFile: false, mcpServers: {}, dbPath: join(dir, 'own.db'),
    config: { authMode: 'local', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'k', model: 'm1', models: [{ id: 'm1', model: 'fake-model', contextWindow: 8000 }], retrieval: { mode: 'lexical' } }
  });
  try {
    const data = await (await fetch(`http://127.0.0.1:${own.address().port}/api/context`)).json();
    assert.equal(data.window, 8000);
    assert.equal(data.windowFrom, 'setting');
    const sent = await fetch(`http://127.0.0.1:${own.address().port}/api/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Keep my full input. '.repeat(3500) })
    });
    const stream = await sent.text();
    assert.match(stream, /may exceed the model/);
    const { id } = JSON.parse(stream.split('data:')[1].split('\n')[0]);
    const history = await (await fetch(`http://127.0.0.1:${own.address().port}/api/chats/${id}`)).json();
    assert.equal(history.messages.length, 1);
    assert.ok(history.messages[0].content === 'Keep my full input. '.repeat(3500), 'the stored input is byte-for-byte unchanged');
  } finally { await own.shutdown(); }
});
