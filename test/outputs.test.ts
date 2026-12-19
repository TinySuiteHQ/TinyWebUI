// Outputs: files the model makes in a chat (create_file, generate_image).
// The tool stores the bytes and answers with an output note; the page reads
// that note out of the tool result and draws a card. The route never runs a
// file the model wrote on this origin: HTML is shown as text, SVG is sandboxed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Store, ALL_USERS } from '../server/store/index.ts';
import { callCreateFile, callGenerateImage, MAX_FILE_CHARS } from '../server/tools/output_tool.ts';
import { generateImage } from '../server/files/image_generation.ts';
import { outputNote, parseOutputNotes, formatSize } from '../shared/output_note.ts';
import { configProblems, DEFAULTS } from '../server/config/config.ts';
import { EVENT } from '../shared/events.ts';
import { createModel, applyEvent, finishTurn, replay, type StoredMessage } from '../web/src/model/turn_model.ts';

// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

function chatStore() {
  const store = new Store(':memory:');
  const chat = store.chats.create({ title: 'Report' }, null);
  return { store, chatId: chat.id };
}

test('the output note round-trips, and finds every note in a result', () => {
  const a = { id: 'a1b2', filename: 'q3 "final".md', mime: 'text/markdown', size: 1234 };
  const b = { id: 'c3d4', filename: 'logo.png', mime: 'image/png', size: 99 };
  assert.deepEqual(parseOutputNotes(`${outputNote(a)}\nCreated.\n${outputNote(b)}`), [a, b]);
  assert.deepEqual(parseOutputNotes('no notes here'), []);
  assert.equal(formatSize(812), '812 B');
  assert.equal(formatSize(14540), '14.2 KB');
});

test('create_file stores the text and answers with a note', () => {
  const { store, chatId } = chatStore();
  const result = callCreateFile({ filename: '../../etc/report.md', content: '# Q3\n\nUp 4%.' }, { store, chatId });
  const [note] = parseOutputNotes(result);
  assert.ok(note, result);
  assert.equal(note.filename, 'report.md', 'folders are stripped from the name');
  assert.equal(note.mime, 'text/markdown');
  assert.match(result, /do not paste its contents/);
  assert.equal(store.outputs.data(note.id, null)!.toString('utf8'), '# Q3\n\nUp 4%.');
  assert.equal(store.outputs.library(null)[0].chatTitle, 'Report');
});

test('create_file refuses what it cannot make', () => {
  const { store, chatId } = chatStore();
  assert.match(callCreateFile({ filename: 'deck.pptx', content: 'x' }, { store, chatId }), /^Error: "\.pptx" files are not supported/);
  assert.match(callCreateFile({ filename: '.md', content: 'x' }, { store, chatId }), /^Error: filename is required/);
  assert.match(callCreateFile({ filename: 'a.md' }, { store, chatId }), /^Error: content is required/);
  assert.match(callCreateFile({ filename: 'a.txt', content: 'x'.repeat(MAX_FILE_CHARS + 1) }, { store, chatId }), /^Error: content is longer/);
  assert.equal(store.outputs.library(null).length, 0);
});

test('an output is only readable by the owner of its chat, and goes with the chat', () => {
  const store = new Store(':memory:');
  store.db.prepare("INSERT INTO users (id, email, role, status, created_at) VALUES ('u1', 'a@x', 'user', 'approved', 0), ('u2', 'b@x', 'user', 'approved', 0)").run();
  const chat = store.chats.create({ title: 'Mine' }, 'u1');
  const { id } = store.outputs.add(chat.id, { kind: 'file', filename: 'a.txt', mime: 'text/plain', data: Buffer.from('hi') });
  assert.ok(store.outputs.get(id, 'u1'));
  assert.equal(store.outputs.get(id, 'u2'), null);
  assert.equal(store.outputs.data(id, 'u2'), null);
  assert.deepEqual(store.outputs.library('u2'), []);
  store.chats.delete(chat.id, 'u1');
  assert.equal(store.outputs.get(id, ALL_USERS), null);
});

test('generate_image stores the picture; a failure is an error result, not a throw', async () => {
  const { store, chatId } = chatStore();
  const ok = await callGenerateImage({ prompt: 'a fox', filename: 'Fox Logo.png', size: '512x512' }, {
    store, chatId, generate: async (prompt, { size }) => { assert.equal(prompt, 'a fox'); assert.equal(size, '512x512'); return { mime: 'image/png', data: PNG }; }
  });
  const [note] = parseOutputNotes(ok);
  assert.equal(note.filename, 'Fox Logo.png');
  assert.equal(note.mime, 'image/png');
  const failed = await callGenerateImage({ prompt: 'a fox' }, { store, chatId, generate: async () => { throw new Error('quota'); } });
  assert.match(failed, /^Error: the image could not be generated \(quota\)/);
  assert.match(await callGenerateImage({ prompt: ' ' }, { store, chatId, generate: async () => ({ mime: 'image/png', data: PNG }) }), /^Error: prompt is required/);
});

/** A fake provider that answers both image API shapes. */
async function fakeProvider() {
  const seen: { url: string, body: any, auth?: string }[] = [];
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ url: req.url!, body, auth: req.headers.authorization });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/images/generations') return res.end(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }));
      if (req.url === '/v1/chat/completions') {
        return res.end(JSON.stringify({ choices: [{ message: { content: '', images: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` } }] } }] }));
      }
      res.statusCode = 400; res.end(JSON.stringify({ error: { message: 'bad model' } }));
    });
  });
  const port = await new Promise<number>((r) => srv.listen(0, '127.0.0.1', () => r((srv.address() as any).port)));
  return { seen, base: `http://127.0.0.1:${port}/v1`, close: () => srv.close() };
}

test('generateImage speaks both the images API and chat image output', async () => {
  const p = await fakeProvider();
  try {
    const cfg = { baseUrl: '', apiKey: '', connectors: [{ id: 'img', baseUrl: p.base, apiKey: 'sk-1' }], imageGeneration: { model: 'gpt-image-1', connector: 'img', api: 'images' as const, size: '1024x1024' } };
    const a = await generateImage(cfg, 'a fox');
    assert.equal(a.mime, 'image/png');
    assert.deepEqual(p.seen[0], { url: '/v1/images/generations', body: { model: 'gpt-image-1', prompt: 'a fox', n: 1, size: '1024x1024' }, auth: 'Bearer sk-1' });

    const b = await generateImage({ ...cfg, imageGeneration: { ...cfg.imageGeneration, api: 'chat' as const, size: '' } }, 'a fox');
    assert.equal(b.data.length, PNG.length);
    assert.deepEqual(p.seen[1].body.modalities, ['image', 'text']);

    await assert.rejects(generateImage({ ...cfg, connectors: [{ id: 'img', baseUrl: `${p.base}/nope` }] }, 'x'), /HTTP 400: bad model/);
    await assert.rejects(generateImage({ ...cfg, imageGeneration: { ...cfg.imageGeneration, model: '' } }, 'x'), /not configured/);
  } finally { p.close(); }
});

test('generateImage gives up on a provider that never answers, and on an image over 20 MB', async () => {
  const hung: import('node:http').ServerResponse[] = [];
  const srv = createServer((req, res) => {
    if (req.url === '/big.png') { res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(21 * 1024 * 1024) }); return res.end(); }
    if (req.url === '/v1/images/generations') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ data: [{ url: `http://127.0.0.1:${port}/big.png` }] }));
    }
    hung.push(res); // never answered
  });
  const port = await new Promise<number>((r) => srv.listen(0, '127.0.0.1', () => r((srv.address() as any).port)));
  const before = process.env.TINYWEBUI_STREAM_STALL_MS;
  try {
    const cfg = { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: '', connectors: [], imageGeneration: { model: 'm', api: 'images' as const } };
    await assert.rejects(generateImage(cfg, 'x'), /larger than 20 MB/);

    process.env.TINYWEBUI_STREAM_STALL_MS = '200';
    const slow = { ...cfg, imageGeneration: { ...cfg.imageGeneration, api: 'chat' as const } };
    await assert.rejects(generateImage(slow, 'x'), /did not answer within/);
    // Stopped by the person: their abort, not the time limit.
    const ac = new AbortController();
    const stopped = generateImage(slow, 'x', { signal: ac.signal });
    ac.abort();
    await assert.rejects(stopped, (err: Error) => !/did not answer within/.test(err.message));
  } finally {
    if (before === undefined) delete process.env.TINYWEBUI_STREAM_STALL_MS; else process.env.TINYWEBUI_STREAM_STALL_MS = before;
    for (const res of hung) res.destroy();
    srv.close();
  }
});

test('imageGeneration is validated', () => {
  const base = { ...DEFAULTS, connectors: [{ id: 'img', baseUrl: 'http://x' }] };
  const problems = (g: unknown) => configProblems({ ...base, imageGeneration: g }).filter((m) => m.includes('imageGeneration'));
  assert.deepEqual(problems({ ...DEFAULTS.imageGeneration, model: 'm', connector: 'img' }), []);
  assert.deepEqual(problems({ ...DEFAULTS.imageGeneration, api: 'magic' }), ['imageGeneration.api must be one of images, chat']);
  assert.deepEqual(problems({ ...DEFAULTS.imageGeneration, connector: 'nope' }), ['imageGeneration.connector "nope" is not one of the connectors']);
  assert.deepEqual(problems({ ...DEFAULTS.imageGeneration, size: 'big' }), ['imageGeneration.size must look like 1024x1024']);
  assert.deepEqual(problems({ ...DEFAULTS.imageGeneration, colour: 'red' }), ['unknown setting "imageGeneration.colour"']);
});

test('the transcript shows a turn\'s outputs under it, live and reopened alike', () => {
  const note = outputNote({ id: 'f1', filename: 'r.md', mime: 'text/markdown', size: 5 });
  const live = createModel();
  for (const ev of [
    { type: EVENT.TOOL_CALL, id: 'c1', name: 'create_file', args: { filename: 'r.md' } },
    { type: EVENT.TOOL_RESULT, id: 'c1', result: `${note}\nCreated r.md.` },
    { type: EVENT.TOOL_CALL, id: 'c2', name: 'create_file', args: {} },
    { type: EVENT.TOOL_RESULT, id: 'c2', result: 'Error: content is required, as a string.' },
    { type: EVENT.TEXT, delta: 'Here it is.' }
  ]) applyEvent(live, ev as any, 1);
  finishTurn(live, 2);
  const turn = live.items.find((i) => i.kind === 'turn') as any;
  assert.deepEqual(turn.outputs, [{ id: 'f1', filename: 'r.md', mime: 'text/markdown', size: 5 }]);

  const stored: StoredMessage[] = [
    { role: 'user', content: 'write it', seq: 0 },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'create_file', arguments: '{}' } }], seq: 1 },
    { role: 'tool', tool_call_id: 'c1', content: `${note}\nCreated r.md.`, seq: 2 },
    { role: 'assistant', content: 'Here it is.', seq: 3 }
  ] as any;
  const reopened = createModel();
  replay(reopened, stored);
  assert.deepEqual((reopened.items.find((i) => i.kind === 'turn') as any).outputs, turn.outputs);
});

// The route, through the real server: what the browser is handed for each kind.
test('outputs are served so that nothing the model wrote runs on this origin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tinywebui-outputs-'));
  const { start } = await import('../server/server.ts');
  const srv = await start({ port: 0, host: '127.0.0.1', configFile: false, dbPath: join(dir, 'chats.db'), mcpServers: {}, config: { authMode: 'local', autoTitle: false } });
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const { Store: S } = await import('../server/store/index.ts');
    const store = new S(join(dir, 'chats.db'));
    const chat = store.chats.create({ title: 'T' }, null);
    const html = store.outputs.add(chat.id, { kind: 'file', filename: 'page.html', mime: 'text/html', data: Buffer.from('<script>alert(1)</script>') });
    const svg = store.outputs.add(chat.id, { kind: 'file', filename: 'd.svg', mime: 'image/svg+xml', data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') });
    const png = store.outputs.add(chat.id, { kind: 'image', filename: 'p.png', mime: 'image/png', data: PNG });
    store.close();

    const view = await fetch(`${base}/api/outputs/${html.id}/raw`);
    assert.equal(view.headers.get('content-type'), 'text/plain; charset=utf-8', 'HTML is shown as its source');
    assert.equal(await view.text(), '<script>alert(1)</script>');
    const save = await fetch(`${base}/api/outputs/${html.id}/raw?download=1`);
    assert.equal(save.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(save.headers.get('content-disposition')!, /^attachment; filename\*=UTF-8''page\.html$/);

    const s = await fetch(`${base}/api/outputs/${svg.id}/raw`);
    assert.equal(s.headers.get('content-type'), 'image/svg+xml');
    assert.match(s.headers.get('content-security-policy')!, /sandbox/);
    assert.match(s.headers.get('content-security-policy')!, /default-src 'none'/);

    const p = await fetch(`${base}/api/outputs/${png.id}/raw`);
    assert.equal(p.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await p.arrayBuffer()).length, PNG.length);

    assert.equal((await fetch(`${base}/api/outputs/nope/raw`)).status, 404);
    const list = await (await fetch(`${base}/api/outputs`)).json();
    assert.deepEqual(list.outputs.map((o: any) => o.filename).sort(), ['d.svg', 'p.png', 'page.html']);
    assert.ok(list.outputs.every((o: any) => !('data' in o)), 'the list never carries the bytes');
  } finally {
    await srv.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
