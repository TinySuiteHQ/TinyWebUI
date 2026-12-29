// Model discovery: read the window a local endpoint serves, not the model's
// trained maximum, and fall back to llama.cpp's /props when /models is silent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { discoverModels, suggestedMaxOutputTokens } from '../server/config/discovery.ts';

const start = (handler) => new Promise((resolve) => {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => server.close(done))
  }));
});

test('llama.cpp meta.n_ctx wins over its trained context_length, and output gets a sensible cap', async () => {
  const mock = await start((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [
      { id: 'qwen', context_length: 1048576, meta: { n_ctx: 150016 }, architecture: { input_modalities: ['text', 'image'] } },
      { id: 'small', max_model_len: 32768, max_output_tokens: 4096, name: 'Small model' }
    ] }));
    res.statusCode = 404;
    res.end('{}');
  });
  try {
    const out = await discoverModels(`${mock.url}/v1`);
    assert.equal(out.supported, true);
    const qwen = out.models.find((m) => m.id === 'qwen');
    assert.equal(qwen.contextWindow, 150016, 'the served window, not the trained 1M');
    assert.equal(qwen.maxOutputTokens, 8192);
    assert.equal(qwen.images, true);
    const small = out.models.find((m) => m.id === 'small');
    assert.equal(small.contextWindow, 32768);
    assert.equal(small.maxOutputTokens, 4096, 'the endpoint reported its own output cap');
    assert.equal(small.label, 'Small model');
    assert.equal(small.images, undefined, 'no modality field means it did not say');
  } finally { await mock.close(); }
});

test('when /models has no window, a single local model asks llama.cpp /props', async () => {
  const seen = [];
  const mock = await start((req, res) => {
    seen.push(req.url);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'local' }] }));
    if (req.url?.startsWith('/props')) return res.end(JSON.stringify({ default_generation_settings: { n_ctx: 65536 } }));
    res.statusCode = 404;
    res.end('{}');
  });
  try {
    const out = await discoverModels(`${mock.url}/v1`);
    assert.equal(out.models[0].contextWindow, 65536);
    assert.equal(out.models[0].maxOutputTokens, suggestedMaxOutputTokens(65536));
    assert.ok(seen.some((u) => u === '/props?model=local'), `expected /props?model=local, saw ${seen.join(', ')}`);
  } finally { await mock.close(); }
});

test('an empty but valid model list is still a successful listing', async () => {
  const mock = await start((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [] }));
  });
  try {
    const out = await discoverModels(`${mock.url}/v1`);
    assert.equal(out.supported, true);
    assert.deepEqual(out.models, []);
  } finally { await mock.close(); }
});

test('a rejected key is an answer the page can show, not a throw', async () => {
  const mock = await start((_req, res) => {
    res.statusCode = 401;
    res.end('{}');
  });
  try {
    const out = await discoverModels(`${mock.url}/v1`, 'wrong');
    assert.equal(out.supported, false);
    assert.match(out.error, /rejected the key/);
    assert.deepEqual(out.models, []);
  } finally { await mock.close(); }
});

test('the suggested output cap leaves room for the prompt on small windows', () => {
  assert.equal(suggestedMaxOutputTokens(150016), 8192);
  assert.equal(suggestedMaxOutputTokens(32768), 8192);
  assert.equal(suggestedMaxOutputTokens(8192), 2048);
  assert.equal(suggestedMaxOutputTokens(undefined), undefined);
});
