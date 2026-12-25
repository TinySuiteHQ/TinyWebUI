// Run against one or more built checkouts. Each uses a seeded, disposable database and the same local stream.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import jpeg from 'jpeg-js';
import { chromium } from 'playwright-core';
import { layoutProvider } from './provider.js';

const opts = process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' };
const browser = await chromium.launch({ headless: true, ...opts }).catch(() => chromium.launch({ headless: true, channel: 'msedge' }));
const provider = await layoutProvider();
const dir = mkdtempSync(join(tmpdir(), 'tinywebui-performance-'));
const roots = process.argv.slice(2);
const sizes = [100, 1000, 10000];
const data = [];
const images = process.env.TINYWEBUI_BENCH_IMAGES === '1' ? (() => {
  const size = 128;
  const pixels = Buffer.alloc(size * size * 4);
  let seed = 5381;
  for (let i = 0; i < pixels.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    pixels[i] = i % 4 === 3 ? 255 : seed >>> 24;
  }
  return [{ mime: 'image/jpeg', data: jpeg.encode({ data: pixels, width: size, height: size }, 85).data.toString('base64') }];
})() : undefined;

try {
  for (const [index, root] of (roots.length ? roots : ['.']).entries()) {
    const load = (path) => import(pathToFileURL(resolve(root, path)).href);
    const { Store } = await load('server/store/index.ts');
    const { start } = await load('server/server.ts');
    const dbPath = join(dir, `perf-${index}.db`);
    const store = new Store(dbPath);
    const ids = sizes.map((size) => {
      const { chat } = store.chats.threadFor(size === 10000 ? 'tiny' : `profile-${size}`, `Test ${size}`, null);
      // The built-in persona is irrelevant to the read cost. The separate chat
      // ids keep each transcript's work isolated.
      for (let n = 0; n < size; n++) {
        const role = n % 2 ? 'assistant' : 'user';
        store.messages.add(chat.id, { role, content: role === 'assistant'
          ? ('A paragraph with **emphasis** and a [source](https://example.org/a).\n\n- A point\n- Another point\n\n').repeat(process.env.TINYWEBUI_BENCH_LONG ? 12 : 1)
          : 'Please explain the result.', images: role === 'user' && n % 10 === 0 ? images : undefined, usage: role === 'assistant' ? { prompt_tokens: 1200, completion_tokens: 80, cost: 0.001 } : undefined });
      }
      if (size > 100) store.chats.touch(chat.id, { window_seq: size - 100 });
      return chat.id;
    });
    store.close();
    const app = await start({
      port: 0, host: '127.0.0.1', configFile: false, dbPath, mcpServers: {},
      config: { authMode: 'local', baseUrl: provider.url, apiKey: 'fixture', model: 'layout-model',
        autoTitle: false, retrieval: { mode: 'lexical' } }
    });
    const base = `http://127.0.0.1:${app.address().port}`;
    const current = { root, browser: browser.version(), results: [] };
    data.push(current);
    try {
      for (const [i, id] of ids.entries()) {
        const ctx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
        const page = await ctx.newPage();
        page.setDefaultTimeout(30000);
        const errors = [];
        page.on('pageerror', (err) => errors.push(err.message));
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Performance.enable');
        const metrics = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(({ name, value }) => [name, value]));
        const measure = [];
        for (let trial = 0; trial < 3; trial++) {
          const then = performance.now();
          await page.goto(`${base}/?chat=${id}`);
          try { await page.locator('.answer').last().waitFor({ state: 'attached' }); }
          catch (err) {
            console.log(`${root} · ${sizes[i]} messages: ${errors.join('; ') || err.message.split('\n')[0]}`);
            break;
          }
          const openMs = Math.round(performance.now() - then);
          await cdp.send('HeapProfiler.collectGarbage');
          const snapshot = await metrics();
          const contextStart = performance.now();
          const response = await fetch(`${base}/api/context?chat=${id}`);
          await response.arrayBuffer();
          measure.push({ openMs, nodes: snapshot.Nodes, heapMb: Number((snapshot.JSHeapUsedSize / 1e6).toFixed(2)),
            contextMs: response.ok ? Math.round(performance.now() - contextStart) : null });
        }
        const median = (key) => measure.map((row) => row[key]).sort((a, b) => a - b)[Math.floor(measure.length / 2)] ?? null;
        const start = performance.now();
        const response = await fetch(`${base}/api/context?chat=${id}`);
        await response.arrayBuffer();
        const usageTimes = [];
        for (let trial = 0; trial < 5; trial++) {
          const then = performance.now();
          const query = new URLSearchParams({ report: '1', conversation: id, group: 'model', zone: 'UTC' });
          const usage = await fetch(base + '/api/usage?' + query);
          const data = await usage.json();
          if (usage.ok && data.report?.total.requests === sizes[i] / 2) usageTimes.push(Math.round(performance.now() - then));
        }
        usageTimes.sort((a, b) => a - b);
        current.results.push({ messages: sizes[i], firstOpenMs: measure[0]?.openMs ?? null, reopenMs: measure.slice(1).length ? Math.round(measure.slice(1).reduce((sum, row) => sum + row.openMs, 0) / measure.slice(1).length) : null, openMs: median('openMs'), usageMs: usageTimes[Math.floor(usageTimes.length / 2)] ?? null, nodes: median('nodes'),
          heapMb: median('heapMb'), contextMs: median('contextMs') ?? (response.ok ? Math.round(performance.now() - start) : null) });
        await ctx.close();
        console.log(`${root} · ${sizes[i]} messages measured`);
      }
      const ctx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
      const page = await ctx.newPage();
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Performance.enable');
      const startup = await page.goto(base);
      await page.waitForSelector('#input');
      current.assets = await page.evaluate((html) => {
        const head = new DOMParser().parseFromString(html, 'text/html').head;
        const urls = new Set([...head.querySelectorAll('script[src], link[rel="stylesheet"], link[rel="modulepreload"]')]
          .map((el) => new URL(el.getAttribute('src') || el.getAttribute('href'), location.href))
          .filter((url) => url.pathname.startsWith('/assets/')).map((url) => url.href));
        return performance.getEntriesByType('resource').filter((entry) => urls.has(entry.name))
          .reduce((out, entry) => ({ transfer: out.transfer + entry.transferSize, decoded: out.decoded + entry.decodedBodySize }), { transfer: 0, decoded: 0 });
      }, await startup.text());
      const metric = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(({ name, value }) => [name, value]));
      for (const [label, target] of [['streamingMs', base], ['longThreadStreamingMs', base + '/?chat=' + ids.at(-1)]]) {
        const streaming = [];
        for (let trial = 0; trial < 3; trial++) {
          await page.goto(target);
          if (target !== base) await page.locator('.answer').last().waitFor({ state: 'attached' });
          await page.evaluate(() => {
            window.layoutLongTasks = [];
            window.sendToLive = null;
            new PerformanceObserver((list) => window.layoutLongTasks.push(...list.getEntries())).observe({ entryTypes: ['longtask'] });
            document.querySelector('#send').addEventListener('click', () => {
              const start = performance.now();
              const observer = new MutationObserver(() => {
                if (!document.querySelector('.turn.live')) return;
                window.sendToLive = performance.now() - start;
                observer.disconnect();
              });
              observer.observe(document.querySelector('#wrap'), { childList: true, subtree: true, attributes: true });
            }, { once: true, capture: true });
          });
          await page.fill('#input', 'long layout reply');
          const before = await metric();
          await page.click('#send');
          await page.locator('.turn.live').waitFor();
          await page.locator('.turn.live').waitFor({ state: 'detached' });
          const after = await metric();
          const durations = Object.fromEntries(['ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'TaskDuration']
            .map((key) => [key, Math.round((after[key] - before[key]) * 1000)]));
          const observation = await page.evaluate(() => ({
            sendToLive: Math.round(window.sendToLive), longTasks: window.layoutLongTasks.length
          }));
          streaming.push({ ...durations, ...observation });
        }
        current[label] = Object.fromEntries(Object.keys(streaming[0]).map((key) => [key, streaming.map((r) => r[key]).sort((a, b) => a - b)[1]]));
      }
      if (process.env.TINYWEBUI_BENCH_CONCURRENT === '1') {
        const readings = [];
        for (let trial = 0; trial < 3; trial++) {
          const times = await Promise.all(Array.from({ length: 8 }, async () => {
            const start = performance.now();
            const res = await fetch(`${base}/api/chats/${ids.at(-1)}?limit=60`);
            const history = await res.json();
            if (!res.ok || !history.page || history.messages.filter((row) => row.role === 'user').length !== 60) throw new Error('incomplete history page');
            return performance.now() - start;
          }));
          readings.push(...times);
        }
        readings.sort((a, b) => a - b);
        current.concurrent = { readers: 8, p95Ms: Math.round(readings[Math.ceil(readings.length * 0.95) - 1]) };
      }
      await ctx.close();
    } finally { await app.shutdown(); }
  }
  console.log(JSON.stringify(data, null, 2));
} finally {
  await browser.close();
  provider.close();
  rmSync(dir, { recursive: true, force: true });
}
