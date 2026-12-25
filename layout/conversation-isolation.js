import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { start } from '../server/server.ts';
import { Store } from '../server/store/index.ts';
import { layoutProvider } from './provider.js';

const dir = mkdtempSync(join(tmpdir(), 'tinywebui-isolation-'));
const dbPath = join(dir, 'test.db');
let app, provider, browser;
try {
  const store = new Store(dbPath);
  for (const id of ['one', 'two']) store.chats.create({ id, title: id });
  store.chats.create({ id: 'media', title: 'media' });
  store.messages.add('media', { role: 'user', content: 'With an image', images: [{ mime: 'image/png', data: 'AAAA' }] });
  store.messages.add('media', { role: 'assistant', content: 'Image reply' });
  const history = store.chats.create({ id: 'history', title: 'history' });
  for (let turn = 0; turn < 125; turn++) {
    store.messages.add(history.id, { role: 'user', content: 'Question ' + turn });
    store.messages.add(history.id, { role: 'assistant', content: 'Answer ' + turn });
  }
  const { chat: thread } = store.chats.threadFor('tiny', 'Tiny', null);
  const oldImage = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=';
  for (let turn = 0; turn < 70; turn++) {
    store.messages.add(thread.id, { role: 'user', content: 'Assistant question ' + turn,
      ...(turn === 0 ? { images: [{ filename: 'old.png', mime: 'image/png', data: oldImage }] } : {}) });
    store.messages.add(thread.id, { role: 'assistant', content: turn === 0
      ? 'An archived phrase and a [saved link](https://example.org/archived).' : 'Assistant answer ' + turn });
  }
  store.close();

  provider = await layoutProvider();
  app = await start({
    port: 0, host: '127.0.0.1', configFile: false, dbPath, mcpServers: {},
    config: { authMode: 'local', baseUrl: provider.url, apiKey: 'fixture', model: 'layout-model',
      autoTitle: false, retrieval: { mode: 'lexical' } }
  });
  const chrome = process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' };
  browser = await chromium.launch({ ...chrome, headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const base = 'http://127.0.0.1:' + app.address().port;
  await page.goto(base + '/?chat=one');
  await page.locator('#input').waitFor();
  async function send(text) {
    await page.fill('#input', text);
    await page.press('#input', 'Enter');
  }
  async function open(id) {
    await page.locator('#side .chat-item', { hasText: new RegExp('^' + id + '$') }).first().click();
    await page.waitForURL('**/?chat=' + id);
  }

  const posts = [];
  page.on('request', (req) => {
    if (!req.url().endsWith('/api/chat')) return;
    const { chatId, message } = req.postDataJSON();
    posts.push({ chatId, message });
  });

  // Release the queue response only after the user is in the other chat.
  const queueGate = Promise.withResolvers();
  await page.route('**/queue', async (route) => {
    await queueGate.promise;
    await route.fulfill({ status: 409, json: { error: 'run ended' } });
  });
  await send('long layout reply');
  await page.locator('.answer.streaming').waitFor();
  const queued = page.waitForRequest((req) => req.url().endsWith('/queue'));
  await send('for one only');
  await queued;
  await open('two');
  await page.fill('#input', 'draft in two');
  queueGate.resolve();
  await open('one');
  await page.getByText('for one only', { exact: true }).waitFor();
  assert.deepEqual(posts, [{ chatId: 'one', message: 'long layout reply' }]);

  await page.getByRole('button', { name: 'Send', exact: true }).waitFor();
  const uploadGate = Promise.withResolvers();
  await page.route('**/documents', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await uploadGate.promise;
    await route.fulfill({ status: 400, json: { error: 'fixture upload failure' } }).catch(() => {});
  });
  await page.locator('#form input[type=file]').first().setInputFiles({
    name: 'one.txt', mimeType: 'text/plain', buffer: Buffer.from('abc')
  });
  await page.locator('.attachment-card').waitFor();
  const uploading = page.waitForRequest((req) => req.url().endsWith('/documents') && req.method() === 'POST');
  await send('private draft for one');
  await uploading;
  await open('two');
  uploadGate.resolve();
  assert.equal(await page.inputValue('#input'), 'draft in two');
  assert.equal(await page.locator('.attachment-card').count(), 0);
  await open('one');
  await page.locator('.attachment-card').waitFor();
  assert.equal(await page.inputValue('#input'), 'private draft for one');
  await open('history');
  await page.getByText('Answer 124', { exact: true }).waitFor();
  assert.ok(await page.locator('#log .msg.assistant.answer').count() <= 60);
  await page.getByRole('button', { name: 'Earlier messages' }).click();
  await page.getByText('Answer 64', { exact: true }).waitFor();
  await page.locator('#chatOutline').getByRole('button', { name: 'Question 0', exact: true }).click();
  await page.getByText('Answer 0', { exact: true }).waitFor();
  const direct = page.getByRole('button', { name: 'Branch from this reply' }).first();
  let branchPosts = 0;
  const branchGate = Promise.withResolvers();
  await page.route('**/fork', async (route) => {
    branchPosts++;
    await branchGate.promise;
    await route.continue();
  });
  const directRequest = page.waitForRequest('**/fork');
  await direct.evaluate((button) => { button.click(); button.click(); });
  assert.equal((await directRequest).postDataJSON().withFiles, false);
  assert.equal(await page.locator('#historyDialog[open]').count(), 0);
  branchGate.resolve();
  await page.waitForURL((url) => url.searchParams.get('chat') !== 'history');
  assert.equal(branchPosts, 1);
  await page.unroute('**/fork');

  await open('media');
  await page.getByRole('button', { name: 'Branch from this reply' }).click();
  const dialog = page.locator('#historyDialog[open]');
  const include = dialog.getByRole('checkbox', { name: 'Include attachments' });
  assert.equal(await include.isChecked(), true);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Delete answer' }).click();
  await dialog.getByText("This can't be undone.").waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await page.getByText('Image reply', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Branch from this reply' }).click();
  await include.uncheck();
  const noFiles = page.waitForRequest('**/fork');
  await dialog.getByRole('button', { name: 'Create branch' }).click();
  assert.equal((await noFiles).postDataJSON().withFiles, false);
  await page.waitForURL((url) => url.searchParams.get('chat') !== 'media');

  const pendingBranch = Promise.withResolvers();
  await page.route('**/fork', async (route) => {
    await pendingBranch.promise;
    await route.continue();
  });
  const requested = page.waitForRequest('**/fork');
  await page.getByRole('button', { name: 'Branch from this reply' }).click();
  await requested;
  await open('two');
  pendingBranch.resolve();
  await page.getByText('media (branch) (branch)', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('chat'), 'two');
  await page.unroute('**/fork');

  await page.locator('#account').click();
  if (await page.locator('#openSettings').isVisible()) await page.locator('#openSettings').click();
  await page.locator('#settingsDialog').getByRole('button', { name: 'Chat behaviour' }).click();
  const historyOptions = page.locator('summary', { hasText: 'History and context' });
  assert.equal(await page.locator('#keepTurns').isVisible(), false);
  await historyOptions.click();
  await page.locator('#keepTurns').fill('99');
  await historyOptions.click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  assert.equal(await page.locator('#keepTurns').isVisible(), true);
  await page.getByRole('button', { name: 'Close settings' }).click();
  await page.getByRole('dialog', { name: 'Discard unsaved settings?' }).getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await page.locator('#keepTurns').inputValue(), '99');
  await page.getByRole('button', { name: 'Close settings' }).click();
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await page.locator('#settingsDialog').waitFor({ state: 'hidden' });

  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.locator('#account').click();
  if (await page.locator('#openSettings').isVisible()) await page.locator('#openSettings').click();
  await page.locator('#settingsDialog').getByRole('button', { name: 'Appearance' }).click();
  await page.locator('#appearance input[type=file]').setInputFiles({
    name: 'layout.css', mimeType: 'text/css',
    buffer: Buffer.from('/* TinyWebUI theme: Layout sample */\n:root[data-theme="custom"] { --raise: #202630; }')
  });
  await page.locator('.theme-preview').getByText('Layout sample', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Delete "Layout sample"' }).click();
  const themeDialog = page.getByRole('dialog', { name: 'Delete Layout sample?' });
  await themeDialog.waitFor();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.confirmation-dialog')).backgroundColor === 'rgb(32, 38, 48)');
  assert.equal(await themeDialog.getByRole('button', { name: 'Cancel' }).evaluate((button) => button === document.activeElement), true);
  await page.keyboard.press('Escape');
  await themeDialog.waitFor({ state: 'hidden' });
  await page.locator('.theme-preview').getByText('Layout sample', { exact: true }).waitFor();

  await page.goto(base + '/?chat=' + thread.id);
  await page.locator('#log').getByText('Assistant answer 69', { exact: true }).waitFor();
  assert.equal(await page.getByText('An archived phrase', { exact: false }).count(), 0);
  await page.click('#threadMediaBtn');
  await page.locator('#threadMedia img[src*="/image/"]').waitFor();
  await page.locator('#threadMedia .side-tab', { hasText: 'Links' }).click();
  await page.locator('#threadMedia').getByText('saved link', { exact: true }).waitFor();
  await page.locator('#threadMedia').getByRole('button', { name: 'Close', exact: true }).click();
  await page.click('#threadSearchBtn');
  await page.getByRole('searchbox', { name: 'Find in conversation' }).fill('archived phrase');
  await page.locator('#threadSearch li button').first().click();
  await page.locator('#log').getByText('An archived phrase', { exact: false }).waitFor();
  await page.getByRole('button', { name: 'Newer messages', exact: true }).click();
  await page.locator('#log').getByText('Assistant answer 60', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Newer messages', exact: true }).click();
  await page.locator('#log').getByText('Assistant answer 69', { exact: true }).waitFor();

  console.log('Conversation, branch, settings, and theme checks passed');
} finally {
  await browser?.close();
  await app?.shutdown();
  provider?.close();
  rmSync(dir, { recursive: true, force: true });
}
