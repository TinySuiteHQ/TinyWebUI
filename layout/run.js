#!/usr/bin/env node
// The page at the sizes people use it at: phones, an editor's preview pane, a
// tablet, laptops. Each page and menu is opened at each size, with the sidebar
// open and collapsed, and checked for what has gone wrong before: something
// hanging past the window's edge, a menu spilling out of its own box, a box the
// browser scrolled although nobody can scroll it back, table headers on top of
// each other, a rail over the transcript. A screenshot of every state lands in
// layout/out/ for what a check cannot see.
//
// Opt-in (`npm run build:web && npm run test:layout`), not part of `npm test`:
// it needs Chrome, and lives outside test/ because `node --test` runs every
// file there. playwright-core drives the installed Chrome, $CHROME_PATH, or
// its own headless shell (`npx playwright-core install chromium-headless-shell`).
//   --size 783x508     only that size (repeatable)
//   --state files      only states whose name contains this (repeatable)
import assert from 'node:assert/strict';
import { layoutProvider } from './provider.js';
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../', import.meta.url));
const OUT = join(REPO, 'layout', 'out');

/** Real devices and windows, plus the editor pane the trouble was first seen in. */
const SIZES = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'phone landscape', width: 844, height: 390 },
  { name: 'editor pane', width: 783, height: 508 },
  { name: 'tablet landscape', width: 1024, height: 768 },
  { name: 'laptop', width: 1280, height: 720 },
  { name: 'desktop', width: 1440, height: 900 }
];
/** Below this the sidebar is a drawer, so "collapsed" means nothing (stores/ui.ts NARROW). */
const SHELL = 720;
const CHAT_ID = 'layout-long-chat';
const COLLAPSE_KEY = 'tinywebui.side.collapsed';
/** The sidebar's narrowest drag (chat/sidebar/Sidebar.vue SIDE_MIN), remembered under this key. */
const WIDTH_KEY = 'tinywebui.sideWidth';
const SIDE_MIN = 176;

const args = process.argv.slice(2);
const want = (flag) => args.flatMap((a, i) => (a === flag && args[i + 1] ? [args[i + 1]] : []));
const onlySizes = want('--size');
const onlyStates = want('--state');

// ---------- the app, on a database of its own ----------

const ANSWER = (n) => `Here is part ${n}, with the shapes models write.

| Fund | Fee | Domicile | Replication |
|---|---|---|---|
| Example All-World | 0.19% | Ireland | Sampled |
| Example Developed | 0.12% | Ireland | Physical |

\`\`\`ts
export function longLineThatShouldScrollInsideItsOwnBlockRatherThanWidenThePage(argumentNumberOne: string, argumentNumberTwo: number) { return argumentNumberOne.repeat(argumentNumberTwo); }
\`\`\`

A long unbroken link must wrap: https://example.com/a/very/long/path/that/keeps/going/and/going/without/any/spaces/at/all/to/break/on/${'x'.repeat(60)}

${'A paragraph long enough to wrap over several lines at every width, so the measure column is exercised. '.repeat(4)}`;

async function seed(dbPath) {
  const { Store } = await import('../server/store/index.ts');
  const { ALL_USERS } = await import('../server/store/scope.ts');
  const store = new Store(dbPath);
  try {
    store.chats.create({ id: CHAT_ID, title: 'A long chat whose title is long enough to need truncating in the header at narrow widths' });
    for (let n = 1; n <= 6; n++) {
      store.messages.add(CHAT_ID, { role: 'user', content: `Question ${n}: what changed in part ${n}, and how does it compare with the earlier parts?` });
      if (n === 6) {
        const usage = { imageRequest: 'generate_image', input_tokens: 200, output_tokens: 900, image_output_tokens: 875, cost: 0.02 };
        store.messages.add(CHAT_ID, { role: 'assistant', content: '', tool_calls: [
          { id: 'art', type: 'function', function: { name: 'generate_image', arguments: '{}' } }
        ] });
        store.messages.add(CHAT_ID, { role: 'tool', tool_call_id: 'art', content: 'Created a picture.', usage });
        store.usage.addAuxiliary(CHAT_ID, { kind: 'generate_image', model: 'studio', usage });
        // The last reply searched and read first, so it has sources to list (TurnCitations).
        const c = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
        store.messages.add(CHAT_ID, { role: 'assistant', content: '', tool_calls: [c('w1', 'tinysearch__search', { items: [{ query: 'part six' }] }), c('w2', 'tinysearch__scrape_urls', { items: [{ url: 'https://example.com/a' }] })] });
        const hit = (i, title, url) => `<result index="${i}">\n<title>\n${title}\n</title>\n<url>\n${url}\n</url>\n<search_preview>\np\n</search_preview>\n</result>`;
        store.messages.add(CHAT_ID, { role: 'tool', tool_call_id: 'w1', content: `<search_results>\n<item index="1" status="ok">\n<query>\npart six\n</query>\n<results>\n${hit(1, 'Part six, explained at a length that needs truncating on a phone', 'https://news.example.org/six')}\n${hit(2, 'Another view', 'https://blog.example.net/p6')}\n</results>\n</item>\n</search_results>` });
        store.messages.add(CHAT_ID, { role: 'tool', tool_call_id: 'w2', content: '<url_grounded_answers>\n<pages>\n<page index="1" status="ok">\n<question>\nq\n</question>\n<title>\nExample page\n</title>\n<url>\nhttps://www.example.com/a\n</url>\n</page>\n</pages>\n</url_grounded_answers>' });
      }
      store.messages.add(CHAT_ID, { role: 'assistant', content: ANSWER(n),
        usage: { prompt_tokens: 296175, completion_tokens: 3126, cached_tokens: 237568, completion_tokens_details: { image_tokens: 0 }, provider: 'Test provider' } });
    }
    // One site with an icon, the others without: both looks are drawn.
    store.siteIcons.put({ 'example.com': { mime: 'image/png', data: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAMUlEQVR4nGNgoDaQy7vzHx+mSDNeQ4jVjNUQUjVjGDJqwLAwgOKERJWkTKwheDWTAwB/FJ1ECpWE3gAAAABJRU5ErkJggg==', 'base64') } });
    for (const name of ['quarterly-report-with-a-long-file-name.txt', 'notes.md', 'data.csv']) {
      store.documents.add(CHAT_ID, { filename: name, mime: 'text/plain', content: `The contents of ${name}.\n`.repeat(20) });
    }
    // Enough chats that the list scrolls, so the last row's menu meets the list's bottom edge.
    const day = 24 * 3600 * 1000;
    for (let i = 1; i <= 16; i++) store.chats.create({ title: `Another chat ${i} with a title long enough to be cut`, createdAt: Date.now() - i * day });
    // The last row's menu at its longest: a chat others may not search says so.
    store.chats.setSearchable(store.chats.list(200, ALL_USERS).at(-1).id, false, ALL_USERS);
    const filed = store.chats.create({ title: 'A chat in a folder' });
    store.chats.organize(filed.id, { folder: 'Research' }, ALL_USERS);
    // Assistants: one with a long name and description, a thread with a long message, so rows and the header must truncate.
    store.chats.deliver(filed.id, store.messages.add(filed.id, { role: 'assistant', content: 'An unread report' }));
    const chef = store.assistants.create({
      name: 'Chef Luigi the patient Italian cook', description: 'Recipes from whatever is in the fridge, in metric units, with wine pairings',
      avatar: { kind: 'emoji', emoji: '🍳', color: 'amber' }, prompt: 'You cook.', tools: ['search_chats'], memory: 'own', checkIn: { time: '08:00' }
    }, {}, null);
    const thread = store.chats.threadFor(chef.id, chef.def.name, null).chat;
    store.messages.add(thread.id, { role: 'user', content: 'What can I make with eggs, spinach and a very old piece of parmesan that has been in there for weeks?' });
    // It searched, read and browsed first, so the card has pages to fold away (BrowserCard).
    const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
    store.messages.add(thread.id, { role: 'assistant', content: '', tool_calls: [
      call('s1', 'tinysearch__search', { items: [{ query: 'eggs spinach parmesan recipe with a query long enough to wrap at a phone width' }] }),
      call('s2', 'tinysearch__scrape_urls', { items: [{ url: 'https://www.example.com/recipes/a-very-long-path/that-goes-on-and-on/frittata-with-spinach-and-parmesan' }] }),
      call('s3', 'tinysearch__browser_navigate', { url: 'https://cooking.example.org/' })
    ] });
    store.messages.add(thread.id, { role: 'tool', tool_call_id: 's1', content: '<results>...</results>' });
    store.messages.add(thread.id, { role: 'tool', tool_call_id: 's2', content: '<url_grounded_answers>...</url_grounded_answers>' });
    store.messages.add(thread.id, { role: 'tool', tool_call_id: 's3', content: '- Page URL: https://cooking.example.org/\n- Page Title: Cooking with what you have, a title long enough to be cut' });
    store.messages.add(thread.id, { role: 'assistant', content: ANSWER(1), model: 'layout-model', usage: { prompt_tokens: 120, completion_tokens: 35, completion_tokens_details: { image_tokens: 0 }, cost: 0.02, provider: 'Test provider' } });
    const scout = store.chats.threadFor('tiny', 'Tiny', null).chat;
    for (let i = 0; i < 101; i++) {
      store.chats.deliver(scout.id, store.messages.add(scout.id, { role: 'assistant', content: 'An unread check-in' }));
    }
    store.assistants.create({ name: 'Scout', avatar: { kind: 'tiny', color: 'teal' } }, {}, null);
  } finally { store.close(); }
}

async function startApp() {
  const dir = mkdtempSync(join(tmpdir(), 'tinywebui-layout-'));
  const dbPath = join(dir, 'chats.db');
  await seed(dbPath);
  // In a file, not in code: only then does the MCP page offer to change them.
  const mcpFile = join(dir, 'mcp.json');
  writeFileSync(mcpFile, JSON.stringify({ mcpServers: {
    toy: { command: process.execPath, args: [join(REPO, 'test-fixtures', 'toy-mcp-server.mjs')], env: { TOY_URL: 'https://toy.example', TOY_TOKEN: 'a-literal-secret' } },
    'an-unreachable-server-with-a-long': { url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer literal' } },
    resting: { url: 'https://example.test/mcp', disabled: true }
  } }));
  const { start } = await import('../server/server.ts');
  const provider = await layoutProvider();
  const srv = await start({
    port: 0, host: '127.0.0.1', configFile: false, mcpFile, dbPath,
    config: {
      authMode: 'local', baseUrl: provider.url, apiKey: 'k', model: 'layout-model',
      // A config given in code is read-only, so the model is fixed and the chip
      // opens only for thinking levels: they keep the model menu under test.
      // The second label is long, so the menu's room is tested too.
      models: [
        { id: 'layout-model', label: 'Layout model', model: 'layout-model', thinking: { choices: ['provider', 'low', 'medium', 'high'] } },
        { id: 'layout-large', label: 'Layout model with a long name', model: 'layout-large', mcpServers: ['a-server-with-a-name-long-enough-to-need-the-room', 'kitchen'] }
      ],
      autoTitle: false, retrieval: { mode: 'lexical' }
    }
  });
  return { srv, provider, dir, base: `http://127.0.0.1:${srv.address().port}` };
}

// ---------- what is checked, in the page ----------

/** Runs in the browser. Returns one line per problem. */
function audit() {
  const vw = innerWidth, vh = innerHeight, out = [];
  const label = (el) => el.tagName.toLowerCase() + (el.id ? `#${el.id}` : '') +
    (typeof el.className === 'string' && el.className.trim() ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}` : '');
  const shown = (el) => {
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') return false;
    for (let a = el; a; a = a.parentElement) if (getComputedStyle(a).opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  // Content past a box is fine when something between them clips or scrolls it.
  const held = (el, box, axis) => {
    for (let a = el.parentElement; a && a !== box; a = a.parentElement) {
      if (getComputedStyle(a)[axis === 'x' ? 'overflowX' : 'overflowY'] !== 'visible') return true;
    }
    return false;
  };
  const outermost = (els) => els.filter((el) => !els.includes(el.parentElement));

  if (document.scrollingElement.scrollTop || document.scrollingElement.scrollLeft) out.push('the page itself is scrolled');

  const all = [...document.querySelectorAll('body *')];
  const past = all.filter((el) => {
    const r = el.getBoundingClientRect();
    return r.right > vw + 1 && r.left < vw && shown(el) && !held(el, null, 'x');
  });
  for (const el of outermost(past)) out.push(`past the right edge: ${label(el)} (to ${Math.round(el.getBoundingClientRect().right)}px of ${vw})`);

  for (const el of all) {
    const cs = getComputedStyle(el);
    if (el.scrollTop > 0 && /hidden|clip/.test(cs.overflowY)) out.push(`scrolled though it cannot scroll: ${label(el)} (${Math.round(el.scrollTop)}px down)`);
    if (el.scrollLeft > 0 && /hidden|clip/.test(cs.overflowX)) out.push(`scrolled though it cannot scroll: ${label(el)} (${Math.round(el.scrollLeft)}px across)`);
  }

  for (const box of document.querySelectorAll('.popover, dialog[open]')) {
    if (!shown(box)) continue;
    const r = box.getBoundingClientRect();
    if (r.top < -1 || r.left < -1 || r.bottom > vh + 1 || r.right > vw + 1) {
      out.push(`${label(box)} is not inside the window (${Math.round(r.left)},${Math.round(r.top)} to ${Math.round(r.right)},${Math.round(r.bottom)} in ${vw}×${vh})`);
    }
    const spill = [...box.querySelectorAll('*')].filter((el) => {
      const c = el.getBoundingClientRect();
      return shown(el) && ((c.bottom > r.bottom + 1 && !held(el, box, 'y') && getComputedStyle(box).overflowY === 'visible') ||
        (c.right > r.right + 1 && !held(el, box, 'x') && getComputedStyle(box).overflowX === 'visible'));
    });
    for (const el of outermost(spill)) out.push(`spills out of ${label(box)}: ${label(el)}`);
  }

  for (const row of document.querySelectorAll('thead tr')) {
    const cells = [...row.children].filter(shown);
    for (let i = 1; i < cells.length; i++) {
      if (cells[i - 1].getBoundingClientRect().right > cells[i].getBoundingClientRect().left + 1) out.push(`table headers overlap: "${cells[i - 1].textContent.trim()}" and "${cells[i].textContent.trim()}"`);
    }
    for (const c of cells) if (c.scrollWidth > c.clientWidth + 1 && getComputedStyle(c).textOverflow !== 'ellipsis') out.push(`table header does not fit: "${c.textContent.trim()}"`);
  }

  // A menu's list squeezed to a row or two, scrolling on its own inside the menu.
  for (const list of document.querySelectorAll('.popover .pop-scroll')) {
    if (shown(list) && list.clientHeight + 1 < Math.min(list.scrollHeight, 120)) {
      out.push(`a menu's list is squeezed: ${label(list)} shows ${list.clientHeight}px of ${list.scrollHeight}px`);
    }
  }

  const column = document.querySelector('#log .wrap');
  if (column && shown(column)) {
    const col = column.getBoundingClientRect();
    for (const rail of document.querySelectorAll('.right-rail > *, .outline-rail')) {
      if (!shown(rail)) continue;
      const r = rail.getBoundingClientRect();
      if (r.left < col.right - 1 && r.right > col.left + 1 && r.top < col.bottom && r.bottom > col.top) out.push(`${label(rail)} lies over the transcript`);
    }
  }
  return [...new Set(out)];
}

// ---------- the states, each from a fresh load ----------

/** Still: a moment for the page to draw, then whatever is sliding or fading in has arrived (spinners never do, so they are not waited for). */
async function settle(page) {
  await page.waitForTimeout(250);
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getComputedTiming().endTime === Infinity));
}
/** On a phone the sidebar is a drawer, and on a desktop it may be collapsed: either way #menu brings it out. */
async function showSidebar(page, { narrow, collapsed }) {
  if (narrow || collapsed) { await page.click('#menu'); await settle(page); }
}
async function openSidebarItem(page, shape, selector) {
  await showSidebar(page, shape);
  await page.click(selector);
  await settle(page);
}
async function lastChatMenu(page, shape) {
  await showSidebar(page, shape);
  const last = page.locator('#side .chat-item-wrap').last();
  await last.scrollIntoViewIfNeeded();
  await last.hover();
  await last.locator('.chat-action').click();
}
async function folderMenu(page, shape) {
  await showSidebar(page, shape);
  const heading = page.locator('#side .chat-folder-heading').first();
  await heading.hover();
  await heading.locator('.folder-options').click();
}

/** Each returns false when the state does not exist at this size (nothing is checked then). */
/**
 * Chef's dialog where a memory server keeps its memories apart. No server here
 * does, so the page is told of one; `act` runs with that in place.
 */
async function chefMemories(page, shape, act) {
  const view = { id: 'memories', title: 'Memories', kind: 'table', scope: 'user', pageSize: 50, rowKey: 'id', hasDetail: false,
    params: [{ name: 'q', label: 'Search', type: 'text', maxLength: 200 }, { name: 'sort', label: 'Order', type: 'enum', values: ['relevance', 'recent', 'stale'] }],
    columns: [{ key: 'content', label: 'Memory', format: 'text' }, { key: 'kind', label: 'Type', format: 'text' }, { key: 'at', label: 'Saved', format: 'datetime' }, { key: 'n', label: 'Recalled', format: 'number' }],
    actions: [{ id: 'delete', label: 'Delete', target: 'row', input: null, destructive: true, confirm: 'Delete?' }] };
  const rows = ['Cooks for four on weekdays and wants everything in metric units', `https://example.com/${'long-address-'.repeat(12)}`, 'Allergic to hazelnuts']
    .map((content, i) => ({ id: `m${i}`, content, kind: 'episodic', at: '2026-10-28T10:00:00Z', n: 1200 + i }));
  const answers = [
    ['**/api/assistants/tools', { builtins: [], servers: [{ name: 'tinycontext', memory: true, ownMemory: true, tools: [] }] }],
    ['**/api/assistants/*/memory', { servers: [{ name: 'tinycontext', count: 3, views: [view], error: null }] }],
    ['**/api/assistants/*/memory/*/views/*', { rows, total: 3, offset: 0, limit: 50, hasMore: false, notice: null }]
  ];
  for (const [url, body] of answers) await page.route((u) => new RegExp(`^${url.replace('**', '').replaceAll('*', '[^/]+')}$`).test(u.pathname), (r) => r.fulfill({ json: body }));
  try {
    await openSidebarItem(page, shape, '#open-assistants');
    await page.locator('#side .persona-row', { hasText: 'Chef' }).click();
    await page.click('.messenger-info');
    await page.waitForSelector('dialog[open] .assistant-fields');
    await act();
    await settle(page);
  } finally { await page.unrouteAll({ behavior: 'wait' }); }
  return true;
}

const STATES = [
  { name: 'empty chat', run: async () => true },
  { name: 'empty chat, model menu', run: async (page) => { await page.click('.composer-model'); return true; } },
  { name: 'empty chat, attach menu', run: async (page) => { await page.click('.composer-attach'); return true; } },
  { name: 'empty chat, tools menu', run: async (page) => { await page.click('.composer-tools'); return true; } },
  { name: 'empty chat, tools menu open and switched off', run: async (page) => {
    await page.click('.composer-tools');
    await page.locator('.popover').getByText('toy', { exact: true }).click();
    await page.getByRole('switch', { name: 'toy in this chat' }).click();
    assert.match(await page.locator('.pop-group', { hasText: 'toy' }).innerText(), /0\/2/);
    return true;
  } },
  { name: 'empty chat, context menu', run: async (page) => { await page.click('.composer-context'); await page.waitForSelector('.ctx-parts'); return true; } },
  { name: 'sidebar search', run: async (page, shape) => {
    await openSidebarItem(page, shape, '#side-search');
    await page.waitForSelector('#chatSearch');
    return true;
  } },
  { name: 'sidebar footer resize', run: async (page, shape) => {
    await showSidebar(page, shape);
    const grip = page.locator('.side-foot-resize');
    await grip.waitFor({ state: 'visible' });
    await settle(page);
    const height = async () => (await page.locator('.side-foot').boundingBox()).height;
    const initial = await height();
    const box = await grip.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 - 48);
    await page.mouse.up();
    await settle(page);
    assert.ok(await height() > initial + 30, `drag grows the footer: ${initial} to ${await height()}`);
    await page.reload();
    await page.waitForSelector('#shell');
    await showSidebar(page, shape);
    await page.waitForSelector('.side-foot-resize');
    await settle(page);
    assert.ok(await height() > initial + 30, `footer size survives reload: ${initial} to ${await height()}, saved ${await page.evaluate(() => localStorage.getItem('tinywebui.sideFootExtra'))}`);
    await grip.focus();
    await page.keyboard.press('Home');
    await settle(page);
    assert.ok(Math.abs(await height() - initial) < 2, 'Home restores the minimum');
    await page.keyboard.press('ArrowUp');
    await settle(page);
    assert.ok(await height() > initial + 10, 'keyboard grows the footer');
    await page.keyboard.press('Home');
    if (!shape.narrow) {
      const side = page.locator('#side');
      const widthGrip = page.locator('#side-resize');
      const before = await side.boundingBox();
      const edge = await widthGrip.boundingBox();
      assert.ok(edge.x + edge.width <= before.x + before.width, 'width grip is inside the sidebar');
      await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
      await settle(page);
      assert.ok(Number(await widthGrip.evaluate((el) => getComputedStyle(el, '::after').opacity)) > 0, 'width grip appears on hover');
      await page.mouse.down();
      await page.mouse.move(edge.x + edge.width / 2 + 32, edge.y + edge.height / 2);
      await page.mouse.up();
      assert.ok((await side.boundingBox()).width > before.width + 20, 'width grip resizes the sidebar');
    }
    return true;
  } },
  ...[false, true].map((dark) => ({ name: dark ? 'streaming reply in dark mode with reduced motion' : 'streaming reply', dark, run: async (page) => {
    await page.fill('#input', 'short layout reply https://example.test');
    await page.click('#send');
    await page.locator('#log .msg.user a[href="https://example.test"]').waitFor();
    await page.waitForSelector('.answer.streaming p');
    const positions = await page.evaluate(() => new Promise((resolve) => {
      const answer = document.querySelector('.answer.streaming');
      const line = answer.querySelector('p');
      const frames = [];
      const end = performance.now() + 5000;
      let settledFrames = 0;
      const record = () => {
        const log = document.querySelector('#log');
        frames.push({ top: line.getBoundingClientRect().top, scroll: log.scrollTop, height: log.clientHeight,
          footer: answer.nextElementSibling?.getBoundingClientRect().height, final: answer.classList.contains('final') });
        const settled = answer.classList.contains('final') && answer.hasAttribute('data-seq');
        settledFrames = settled ? settledFrames + 1 : 0;
        if (!answer.isConnected || settledFrames >= 3 || performance.now() >= end) {
          return resolve({ frames, same: answer.isConnected, settled: settledFrames >= 3 });
        }
        requestAnimationFrame(record);
      };
      record();
    }));
    assert.ok(positions.same, 'the streaming answer stays mounted');
    assert.ok(positions.settled, 'the answer finished and received its stored sequence');
    assert.ok(positions.frames.length >= 2, 'at least two frames were sampled');
    const tops = positions.frames.map((frame) => frame.top);
    const changes = positions.frames.filter((frame, i, all) => i === 0 || frame.top !== all[i - 1].top);
    assert.ok(Math.max(...tops) - Math.min(...tops) <= 1, `completion moved the answer ${JSON.stringify(changes)}`);
    await page.waitForFunction(async () => {
      const row = await fetch('/api/chats').then((r) => r.json());
      const id = new URLSearchParams(location.search).get('chat');
      return row.chats.some((c) => c.id === id && !c.unread);
    });
    return true;
  } })),
  { name: 'streaming while reading above', path: `/?chat=${CHAT_ID}`, run: async (page) => {
    await page.fill('#input', 'long layout reply');
    await page.click('#send');
    await page.waitForSelector('.answer.streaming');
    await page.locator('#log').evaluate((el) => { el.scrollTop = 0; });
    await page.waitForSelector('.jump-latest');
    await page.waitForSelector('.answer.streaming', { state: 'detached' });
    assert.ok(await page.locator('#log').evaluate((el) => el.scrollTop <= 1), 'completion did not scroll the reader to the answer');
    await page.waitForFunction(async (id) => {
      const detail = await fetch(`/api/chats/${id}`).then((r) => r.json());
      return !detail.running && detail.unreadThrough > 0;
    }, CHAT_ID);
    const anotherView = await page.context().newPage();
    try {
      await anotherView.goto(page.url());
      await anotherView.bringToFront();
      await anotherView.waitForFunction(async (id) => {
        const detail = await fetch(`/api/chats/${id}`).then((r) => r.json());
        return detail.unreadThrough === 0;
      }, CHAT_ID);
    } finally { await anotherView.close(); }
    return true;
  } },
  { name: 'open activity', path: `/?chat=${CHAT_ID}`, run: async (page) => {
    await page.locator('.activity-row').last().click();
    await page.locator('.tool-step-head').first().click();
    await page.locator('.activity.open').evaluate(el => el.scrollIntoView({ block: 'start' }));
    return true;
  } },
  { name: 'long chat', path: `/?chat=${CHAT_ID}`, run: async () => true },
  { name: 'long chat, model menu', path: `/?chat=${CHAT_ID}`, run: async (page) => { await page.click('.composer-model'); return true; } },
  { name: 'long chat, attach menu', path: `/?chat=${CHAT_ID}`, run: async (page) => { await page.click('.composer-attach'); return true; } },
  { name: 'long chat, tools menu', path: `/?chat=${CHAT_ID}`, run: async (page) => { await page.click('.composer-tools'); return true; } },
  { name: 'long chat, context menu', path: `/?chat=${CHAT_ID}`, run: async (page) => { await page.click('.composer-context'); await page.waitForSelector('.ctx-parts'); return true; } },
  {
    name: 'empty chat, library dialog',
    run: async (page) => {
      await page.click('.composer-attach');
      await page.getByText('Attach from earlier chats').click();
      await page.waitForSelector('dialog[open]');
      return true;
    }
  },
  {
    name: 'long chat, delete answer dialog', path: `/?chat=${CHAT_ID}`,
    run: async (page) => {
      const last = page.locator('#log .turn').last();
      await last.hover();
      await page.locator('[aria-label="Delete answer"]').last().click();
      await page.waitForSelector('dialog[open]');
      return true;
    }
  },
  { name: 'last chat menu', run: async (page, shape) => {
    await lastChatMenu(page, shape);
    const brand = await page.locator('.brand').evaluate((row) => {
      const [home, next] = [row.children[0], row.children[1]].map((el) => el.getBoundingClientRect());
      const name = row.querySelector('.brand-name');
      return { gap: next.left - home.right, cut: name.scrollWidth > name.clientWidth };
    });
    assert.ok(brand.gap <= 8 && !brand.cut, `the brand's hover should reach the search button: ${JSON.stringify(brand)}`);
    return true;
  } },
  { name: 'folder menu', run: async (page, shape) => { await folderMenu(page, shape); return true; } },
  {
    name: 'folder dialog',
    run: async (page, shape) => {
      await folderMenu(page, shape);
      await page.getByText('Name and instructions').click();
      await page.waitForSelector('dialog[open]');
      return true;
    }
  },
  // The sidebar dragged as narrow as it goes.
  { name: 'narrow sidebar', narrowSide: true, run: async (page, shape) => !shape.narrow && !shape.collapsed },
  { name: 'narrow sidebar, last chat menu', narrowSide: true, run: async (page, shape) => { if (shape.narrow || shape.collapsed) return false;
    const home = await page.locator('.brand-home').boundingBox();
    assert.ok(home.width <= home.height + 1, `the logo's hover is ${home.width}px wide`);
    await lastChatMenu(page, shape); return true; } },
  { name: 'files', run: async (page, shape) => { await openSidebarItem(page, shape, '#toggle-files'); return true; } },
  {
    name: 'file viewer',
    run: async (page, shape) => {
      await openSidebarItem(page, shape, '#toggle-files');
      await page.click('.files-main');
      await page.waitForSelector('dialog.viewer[open]', { timeout: 3000 });
      return true;
    }
  },
  { name: 'mcp', run: async (page, shape) => { await openSidebarItem(page, shape, '#toggle-mcp'); return true; } },
  { name: 'mcp, server menu', run: async (page, shape) => {
    await openSidebarItem(page, shape, '#toggle-mcp');
    await page.locator('.server-menu button').last().click();
    await page.waitForSelector('.server-menu-pop');
    return true;
  } },
  { name: 'mcp, server menu, remove asked', run: async (page, shape) => {
    await openSidebarItem(page, shape, '#toggle-mcp');
    await page.locator('.server-menu button').last().click();
    await page.locator('.server-menu-pop').getByRole('menuitem', { name: 'Remove server' }).click();
    await page.waitForSelector('.server-menu-pop .confirm-hint');
    return true;
  } },
  { name: 'mcp, add server dialog', run: async (page, shape) => {
    await openSidebarItem(page, shape, '#toggle-mcp');
    await page.click('#addServer');
    await page.fill('#serverName', 'mealie');
    await page.fill('#serverCommand', 'no-such-program');
    await page.getByRole('button', { name: '+ Add argument' }).click();
    await page.getByLabel('Argument 1', { exact: true }).fill('@example/a-package-with-a-rather-long-name-for-one-row');
    await page.getByRole('button', { name: '+ Add variable' }).click();
    await page.getByRole('button', { name: 'Test connection' }).click();
    await page.waitForSelector('.server-test');
    return true;
  } },
  { name: 'mcp, edit remote server dialog', run: async (page, shape) => {
    await openSidebarItem(page, shape, '#toggle-mcp');
    await page.getByRole('button', { name: 'an-unreachable-server-with-a-long: more' }).click();
    await page.getByText('Edit connection').click();
    await page.waitForSelector('#serverUrl');
    await page.getByText('Advanced settings').click();
    await page.locator('#serverIcons').scrollIntoViewIfNeeded();
    return true;
  } },
  { name: 'mcp, json', run: async (page, shape) => {
    await openSidebarItem(page, shape, '#toggle-mcp');
    await page.click('#editMcpJson');
    await page.waitForSelector('#mcpText');
    return true;
  } },
  { name: 'assistants', run: async (page, shape) => { await openSidebarItem(page, shape, '#open-assistants'); return true; } },
  {
    name: 'assistant thread',
    run: async (page, shape) => {
      await openSidebarItem(page, shape, '#open-assistants');
      await page.locator('#side .persona-row', { hasText: 'Chef' }).click();
      await page.waitForSelector('.messenger-head h2');
      await settle(page);
      return true;
    }
  },
  {
    name: 'text-only token usage', path: `/?chat=${CHAT_ID}`,
    run: async (page) => {
      await page.locator('.turn:not(:has(.turn-citations)) .usage-summary').first().click();
      const details = page.locator('.usage-details');
      assert.match(await details.innerText(), /299,301/);
      assert.doesNotMatch(await details.innerText(), /Images/);
      return true;
    }
  },
  {
    name: 'token usage', path: `/?chat=${CHAT_ID}`,
    run: async (page) => {
      const button = page.locator('.turn:has(.turn-citations) .usage-summary').first();
      await button.click();
      assert.match(await button.innerText(), /296K in · 4\.03K out · 80% cached/);
      const details = page.locator('.usage-details');
      assert.match(await details.innerText(), /237,568 \(80%\)/);
      assert.match(await details.innerText(), /300,401/);
      assert.match(await details.innerText(), /Image request tokens\s+1,100/);
      assert.match(await details.innerText(), /Image output tokens\s+875/);
      await page.keyboard.press('Escape');
      await details.waitFor({ state: 'hidden' });
      await button.press('Enter');
      await details.locator('summary').click();
      await settle(page);
      return true;
    }
  },
  {
    name: 'chat citations', path: `/?chat=${CHAT_ID}`,
    run: async (page) => {
      await page.waitForSelector('.turn-citations > summary');
      await page.locator('.turn-citations > summary').last().scrollIntoViewIfNeeded();
      await page.locator('.turn-citations > summary').last().click();
      // What searches only found is folded on its own; opened too, so the longest list is what is measured.
      const found = page.locator('.turn-citations[open] .citation-found > summary');
      if (await found.count()) await found.last().click();
      await page.waitForSelector('.turn-citations[open] a');
      await page.locator('.turn-citations[open]').scrollIntoViewIfNeeded();
      await settle(page);
      return true;
    }
  },
  {
    name: 'assistant thread pages',
    run: async (page, shape) => {
      await openSidebarItem(page, shape, '#open-assistants');
      await page.locator('#side .persona-row', { hasText: 'Chef' }).click();
      await page.waitForSelector('.browser-pages > summary');
      await page.click('.browser-pages > summary');
      await page.waitForSelector('.browser-pages[open] .browser-links a');
      await settle(page);
      return true;
    }
  },
  {
    name: 'new assistant dialog',
    run: async (page, shape) => {
      await openSidebarItem(page, shape, '#open-assistants');
      await page.click('#newAssistant');
      await page.waitForSelector('dialog[open] .assistant-fields');
      await page.locator('.assistant-section > summary').filter({ hasText: /^Tools/ }).click();
      await page.getByRole('radio', { name: 'Custom', exact: true }).check();
      await settle(page);
      return true;
    }
  },
  {
    name: 'assistant edit dialog',
    run: async (page, shape) => {
      await openSidebarItem(page, shape, '#open-assistants');
      await page.locator('#side .persona-row', { hasText: 'Chef' }).click();
      await page.click('.messenger-info');
      await page.waitForSelector('dialog[open] .assistant-fields');
      await settle(page);
      return true;
    }
  },
  { name: 'assistant memories', run: (page, shape) => chefMemories(page, shape, async () => {
    await page.click('.assistant-memories-open');
    await page.waitForSelector('.assistant-memories .int-table');
  }) },
  { name: 'assistant delete, with memories', run: (page, shape) => chefMemories(page, shape, async () => {
    await page.click('dialog[open] .dialog-actions .danger');
    await page.locator('dialog[open] input[value=keep]').check();
    const thread = page.locator('dialog[open] label.choice', { hasText: 'Delete the conversation too' });
    await thread.locator('input').check();
    await thread.scrollIntoViewIfNeeded();
  }) },
  {
    name: 'assistant memory and privacy',
    run: async (page, shape) => {
      await openSidebarItem(page, shape, '#open-assistants');
      await page.click('#newAssistant');
      await page.waitForSelector('dialog[open] .assistant-fields');
      await page.locator('.assistant-privacy > summary').click();
      // Its own memory, with no server here that keeps one per person: the longest wording.
      await page.locator('.assistant-privacy input[value=own]').check();
      await page.locator('.assistant-privacy .assistant-access').scrollIntoViewIfNeeded();
      await settle(page);
      return true;
    }
  },
  {
    name: 'assistant thread media',
    run: async (page, shape) => {
      await openSidebarItem(page, shape, '#open-assistants');
      await page.locator('#side .persona-row', { hasText: 'Chef' }).click();
      await page.click('#threadMediaBtn');
      await page.waitForSelector('#threadMedia');
      await page.locator('#threadMedia .side-tab', { hasText: 'Links' }).click();
      await settle(page);
      return true;
    }
  },
  {
    name: 'assistant conversation search',
    run: async (page, shape) => {
      await openSidebarItem(page, shape, '#open-assistants');
      await page.locator('#side .persona-row', { hasText: 'Chef' }).click();
      await page.click('#threadSearchBtn');
      // Older answers can be off-screen after the streaming states add replies.
      // Read the seeded paragraph even when Chrome skips rendering that turn.
      const paragraph = page.locator('#log .msg.assistant.answer .md p').first();
      const answer = await paragraph.textContent();
      const query = answer?.trim().split(/\s+/).slice(0, 3).join(' ');
      assert.ok(query, 'the seeded assistant answer has searchable text');
      await page.getByRole('searchbox', { name: 'Find in conversation' }).fill(query);
      await page.waitForFunction(() => CSS.highlights.get('thread-current-match')?.size === 1);
      return true;
    }
  },
  {
    name: 'assistant streaming completion',
    run: async (page, shape) => {
      await openSidebarItem(page, shape, '#open-assistants');
      await page.locator('#side .persona-row', { hasText: 'Chef' }).click();
      await page.locator('.messenger-head .messenger-name', { hasText: 'Chef' }).waitFor();
      const link = 'https://example.test/shared/' + Date.now();
      await page.locator('#input').fill('Short layout reply ' + link);
      await page.locator('#input').press('Enter');
      const message = '#log .msg.user:has(a[href="' + link + '"])';
      const selector = message + ' ~ .turn .msg.assistant.answer';
      await page.locator(message).waitFor();
      await page.locator(selector).filter({ hasText: 'A reply that stays in place.' }).waitFor();
      const bounds = await page.evaluate(async (selector) => {
        const answer = document.querySelector(selector);
        const first = answer.getBoundingClientRect().top + document.querySelector('#log').scrollTop;
        for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
        return [first, answer.getBoundingClientRect().top + document.querySelector('#log').scrollTop];
      }, selector);
      assert.ok(Math.abs(bounds[0] - bounds[1]) <= 1, 'settled assistant reply retains its position');
      return true;
    }
  },
  {
    name: 'usage by conversation',
    run: async (page, shape) => {
      await openSettings(page, shape);
      await page.click('#toggle-statistics');
      await page.locator('#statistics .assistant-tag').first().waitFor();
      const ordinary = page.locator('#statistics .usage-title', { hasText: 'A long chat' });
      assert.equal(await ordinary.evaluate(el => getComputedStyle(el).textAlign), 'left');
      assert.equal(await ordinary.locator('..').locator('.assistant-tag').count(), 0);
      assert.match(await page.locator('#statistics .image-usage').innerText(), /Image request tokens\s+1,100/);
      await ordinary.scrollIntoViewIfNeeded();
      return true;
    }
  },
  {
    name: 'usage filtered to assistants',
    run: async (page, shape) => {
      await openSettings(page, shape);
      await page.click('#toggle-statistics');
      await page.locator('#statistics .kpis').waitFor();
      const [response] = await Promise.all([
        page.waitForResponse((response) => response.url().includes('activity=assistant')),
        page.locator('#usageActivity').selectOption('assistant')
      ]);
      assert.equal(response.status(), 200, await response.text());
      await page.locator('#statistics .kpis').waitFor();
      await page.locator('#statistics .image-usage').waitFor({ state: 'hidden' });
      assert.match(await page.locator('#statistics .data-table').first().innerText(), /Chef Luigi/);
      return true;
    }
  },
  { name: 'drawer', run: async (page, { narrow }) => { if (!narrow) return false; await page.click('#menu'); return true; } },
  {
    name: 'image models',
    run: async (page, shape) => {
      await openSettings(page, shape);
      await page.click('#toggle-models');
      await page.click('#models .add-image-model');
      await page.click('#models .set-back');
      await page.locator('#models .save-bar .primary').click();
      await page.locator('#imModel0:focus').waitFor();
      await page.fill('#imId0', 'studio');
      await page.fill('#imLabel0', 'Studio pictures');
      await page.click('#models .find-models');
      const search = page.getByRole('searchbox', { name: 'Search provider models' });
      await page.locator('.provider-option').first().waitFor();
      assert.equal(await page.locator('.provider-option').count(), 1);
      await search.fill('missing');
      assert.equal(await page.locator('.provider-option').count(), 0);
      await search.fill('CANvas art');
      await search.press('Enter');
      assert.equal(await page.inputValue('#imModel0'), 'example-art');
      assert.equal(await page.inputValue('#imId0'), 'studio');
      assert.equal(await page.inputValue('#imLabel0'), 'Studio pictures');
      assert.deepEqual([await page.inputValue('#imApi0'), await page.inputValue('#imMode0'), await page.inputValue('#imRefs0')], ['chat', 'both', '3']);
      await page.selectOption('#imApi0', 'references');
      await page.locator('.image-output summary').click();
      await page.fill('#sizes0', '1024x1024, 1536x1024');
      await page.locator('#sizes0').blur();
      await page.selectOption('#size0', '1024x1024');
      await settle(page);
      return true;
    }
  },
  {
    name: 'image models by connection',
    run: async (page, shape) => {
      await openSettings(page, shape);
      await page.click('#toggle-models');
      await page.click('#models .add-image-model');
      await page.fill('#imId0', 'old-default');
      await page.fill('#imModel0', 'old-art');
      await page.click('#models .set-back');
      await page.click('#models .add-image-model');
      await page.fill('#imId1', 'studio');
      await page.fill('#imModel1', 'example-art');
      assert.deepEqual([await page.inputValue('#imMode1'), await page.inputValue('#imRefs1')], ['both', '1'], 'a new image model edits too');
      await page.click('#models .set-back');
      await page.locator('#models .model-link', { hasText: 'old-default' }).click();
      await page.getByRole('button', { name: 'Remove image model' }).click();
      await page.waitForTimeout(350); // a double-click is not a second decision
      await page.getByRole('button', { name: 'Click again to remove' }).click();
      await page.locator('#models .model-link', { hasText: 'studio' }).locator('.chip-default').waitFor();
      const connection = page.locator('#models .ep-card').filter({ hasText: 'Default connection' });
      await connection.getByText('Chat models', { exact: true }).waitFor();
      await connection.getByText('Image models', { exact: true }).waitFor();
      await connection.getByText('studio', { exact: true }).scrollIntoViewIfNeeded();
      return true;
    }
  },
  {
    name: 'image model behaviour',
    run: async (page, shape) => {
      await openSettings(page, shape);
      await page.click('#toggle-models');
      await page.click('#models .add-image-model');
      await page.fill('#imId0', 'studio');
      await page.fill('#imModel0', 'example-art');
      const back = page.locator('#settingsDialog .settings-back');
      if (await back.isVisible()) await back.click();
      await page.click('#toggle-chat-behaviour');
      assert.equal(await page.inputValue('#imageShowResults'), 'false', 'results stay hidden until asked for');
      await page.selectOption('#imageShowResults', 'true');
      await page.locator('#imageShowResults').scrollIntoViewIfNeeded();
      await page.locator('#chat-behaviour .save-bar .primary').waitFor();
      return true;
    }
  },
  {
    name: 'model editor',
    run: async (page, shape) => {
      await openSettings(page, shape);
      await page.click('#toggle-models');
      await page.locator('#settingsDialog').getByText('Layout model with a long name', { exact: false }).first().click();
      const servers = page.locator('section.set-group', { has: page.getByRole('heading', { name: 'MCP servers' }) });
      await servers.scrollIntoViewIfNeeded();
      assert.match(await servers.innerText(), /a-server-with-a-name/);
      // The drawn track once lay over its checkbox and swallowed the click.
      const lands = await page.locator('#settingsDialog .set-switch').first().evaluate((el) => {
        el.scrollIntoView({ block: 'center' });
        const { left, top, width, height } = el.getBoundingClientRect();
        return document.elementFromPoint(left + width / 2, top + height / 2)?.tagName;
      });
      assert.equal(lands, 'INPUT', 'a click on a settings switch reaches its checkbox');
      await servers.scrollIntoViewIfNeeded();
      return true;
    }
  },
  {
    name: 'assistant workspace defaults',
    run: async (page, shape) => {
      await openSettings(page, shape);
      await page.click('#toggle-tiny');
      await page.waitForSelector('#tiny.open .assistant-defaults');
      await page.locator('#tiny .assistant-section > summary').evaluateAll(rows => {
        for (const row of rows) row.parentElement.open = true;
        rows[0].scrollIntoView({ block: 'start' });
      });
      await settle(page);
      return true;
    }
  },
  {
    name: 'assistant model overrides',
    run: async (page, shape) => {
      await openSidebarItem(page, shape, '#open-assistants');
      await page.click('#newAssistant');
      await page.fill('#assistantName', 'Model ' + Date.now());
      await page.click('.assistant-model > summary');
      await page.selectOption('#assistantModel', 'layout-model');
      await page.selectOption('#assistantThinking', 'high');
      await page.fill('#assistant-temperature', '0');
      await page.fill('#assistant-maxTokens', '512');
      await page.fill('#assistant-maxToolRounds', '3');
      await page.click('.assistant-model details summary');
      await page.selectOption('#assistant-cacheMode', 'explicit');
      await page.selectOption('#assistant-cacheTtl', '1h');
      await page.selectOption('#assistant-reasoningReplay', 'omit');
      const saved = page.waitForResponse(r => r.url().endsWith('/api/assistants') && r.request().method() === 'POST');
      await page.locator('.assistant-form button[type=submit]').click();
      const { def } = await (await saved).json();
      assert.equal(def.model, 'layout-model');
      assert.deepEqual(def.modelSettings, { thinking: 'high', temperature: 0, maxTokens: 512, maxToolRounds: 3, cacheMode: 'explicit', cacheTtl: '1h', reasoningReplay: 'omit' });
      await page.click('.messenger-info');
      await page.click('.assistant-model > summary');
      assert.equal(await page.inputValue('#assistant-temperature'), '0');
      await page.click('.assistant-model button.link');
      assert.equal(await page.inputValue('#assistant-maxTokens'), '');
      assert.equal(await page.inputValue('#assistantModel'), 'layout-model');
      await page.locator('.assistant-model > summary').evaluate(el => el.scrollIntoView({ block: 'start' }));
      return true;
    }
  },
  {
    name: 'assistant tool approvals',
    run: async (page, shape) => {
      await openSidebarItem(page, shape, '#open-assistants');
      await page.click('#newAssistant');
      await page.fill('#assistantName', 'Layout permissions ' + Date.now());
      await page.locator('.assistant-section > summary').filter({ hasText: /^Tools/ }).click();
      await page.getByRole('radio', { name: 'Custom', exact: true }).check();
      await page.getByRole('checkbox', { name: 'Search conversations' }).check();
      await page.getByRole('radio', { name: 'All tools', exact: true }).check();
      await page.getByRole('radio', { name: 'Custom', exact: true }).check();
      assert.equal(await page.getByRole('checkbox', { name: 'Search conversations' }).isChecked(), true);
      await page.locator('summary').filter({ hasText: /^Tool approvals/ }).click();
      await page.selectOption('#assistantApproval', 'ask-writes');
      const saved = page.waitForResponse(r => r.url().endsWith('/api/assistants') && r.request().method() === 'POST');
      await page.locator('.assistant-form button[type=submit]').click();
      const response = await saved;
      assert.ok(response.ok());
      const { def } = await response.json();
      assert.deepEqual(def.tools, ['search_chats']);
      assert.equal(def.approval, 'ask-writes');
      await page.locator('.messenger-info').click();
      await page.locator('summary').filter({ hasText: /^Tool approvals/ }).click();
      assert.equal(await page.inputValue('#assistantApproval'), 'ask-writes');
      return true;
    }
  },
  {
    name: 'server picker in an assistant dialog',
    run: async (page, shape) => {
      await openSidebarItem(page, shape, '#open-assistants');
      await page.click('#newAssistant');
      await page.waitForSelector('dialog[open] .assistant-fields');
      await page.locator('.assistant-section > summary').filter({ hasText: /^Tools/ }).click();
      await page.getByRole('radio', { name: 'Custom', exact: true }).check();
      const tools = page.locator('.assistant-tools');
      const server = tools.locator('.assistant-server').filter({ hasText: 'toy' });
      await server.locator('summary').click();
      const whole = server.locator('.tool-whole input');
      const echo = server.getByRole('checkbox', { name: /echo/i });
      await echo.check();
      assert.equal(await whole.isChecked(), false);
      await whole.check();
      await echo.uncheck();
      assert.equal(await whole.isChecked(), false);
      assert.equal(await server.getByRole('checkbox', { name: /boom/i }).isChecked(), true);
      await tools.getByRole('searchbox').fill('echo');
      assert.equal(await tools.locator('.assistant-tool').count(), 1);
      await echo.check();
      await tools.getByRole('searchbox').fill('');
      assert.equal(await whole.isChecked(), false);
      await settle(page);
      return true;
    }
  },
  // Every settings section, from the dialog's own rail.
  { name: 'settings', many: true }
];

async function openSettings(page, shape) {
  await openSidebarItem(page, shape, '#account');
  if (await page.locator('#openSettings').isVisible()) await page.click('#openSettings');
  await page.waitForSelector('#settingsDialog[open]');
  await settle(page);
}

// ---------- the run ----------

async function launch() {
  const { chromium } = await import('playwright-core');
  // Last, Playwright's own headless shell (`npx playwright-core install chromium-headless-shell`):
  // WSL has no Chrome, and cannot drive the Windows one over Playwright's pipe.
  const tries = process.env.CHROME_PATH ? [{ executablePath: process.env.CHROME_PATH }] : [{ channel: 'chrome' }, { channel: 'chromium' }, { channel: 'msedge' }, {}];
  for (const opt of tries) {
    try { return await chromium.launch({ headless: true, ...opt }); } catch { /* the next one */ }
  }
  return null;
}

async function main() {
  if (!existsSync(join(REPO, 'dist', 'index.html'))) {
    console.error('layout: dist/ is missing; run `npm run build:web` first.');
    process.exit(1);
  }
  const browser = await launch();
  if (!browser) {
    console.log('layout: SKIPPED, no Chrome found (install Chrome, run `npx playwright-core install chromium-headless-shell`, or set CHROME_PATH to a Chromium build).');
    return;
  }
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  const app = await startApp();
  const failures = [];
  let checked = 0;
  try {
    for (const size of SIZES) {
      if (onlySizes.length && !onlySizes.includes(`${size.width}x${size.height}`)) continue;
      const narrow = size.width <= SHELL;
      for (const collapsed of narrow ? [false] : [false, true]) {
        const ctx = await browser.newContext({ viewport: { width: size.width, height: size.height }, reducedMotion: 'reduce' });
        if (collapsed) await ctx.addInitScript(([k]) => localStorage.setItem(k, '1'), [COLLAPSE_KEY]);
        const page = await ctx.newPage();
        page.setDefaultTimeout(5000);
        const shape = { narrow, collapsed };
        const where = `${size.width}×${size.height} (${size.name}${narrow ? '' : collapsed ? ', sidebar collapsed' : ', sidebar open'})`;
        const tag = `${size.width}x${size.height}${collapsed ? '-collapsed' : ''}`;
        const check = async (state) => {
          await settle(page);
          const problems = await page.evaluate(audit);
          checked++;
          await page.screenshot({ path: join(OUT, `${tag}-${state.replace(/[^a-z0-9]+/gi, '-')}.png`) });
          for (const p of problems) failures.push(`${where} · ${state}: ${p}`);
        };
        let previousDark = false;
        for (const state of STATES) {
          if (onlyStates.length && !onlyStates.some((s) => state.name.includes(s))) continue;
          await page.evaluate(([k, v]) => { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch {} }, [WIDTH_KEY, state.narrowSide ? String(SIDE_MIN) : '']).catch(() => {});
          if (previousDark !== Boolean(state.dark)) {
            previousDark = Boolean(state.dark);
            await page.emulateMedia({ colorScheme: previousDark ? 'dark' : 'light',
              reducedMotion: previousDark ? 'reduce' : 'no-preference' });
          }
          try {
            await page.goto(app.base + (state.path || '/'));
            await page.waitForSelector('#shell', { timeout: 15000 });
            if (state.path) await page.waitForSelector('#log .wrap');
            if (state.many) {
              await openSettings(page, shape);
              // A phone shows one screen at a time: the list first, then each section with a way back to it.
              const back = page.locator('#settingsDialog .settings-back');
              if (await page.locator('#settingsDialog .settings-frame.listing').count()) await check('settings: list');
              const items = page.locator('#settingsDialog .settings-rail-items .nav-item');
              for (let i = 0; i < await items.count(); i++) {
                const name = (await items.nth(i).innerText()).trim().replace(/\s+\d+$/, '');
                await items.nth(i).click();
                await check(`settings: ${name}`);
                if (await back.isVisible()) { await back.click(); await settle(page); }
              }
              continue;
            }
            if (await state.run(page, shape) === false) continue;
            await check(state.name);
          } catch (err) {
            failures.push(`${where} · ${state.name}: could not open (${String(err.message).split('\n')[0]})`);
          }
        }
        await ctx.close();
      }
    }
  } finally {
    await browser.close();
    await app.srv.shutdown();
    app.provider.close();
    rmSync(app.dir, { recursive: true, force: true });
  }
  console.log(`layout: ${checked} states checked; screenshots in ${OUT}`);
  if (failures.length) {
    console.log(`\n${failures.length} problem${failures.length === 1 ? '' : 's'}:\n${failures.map((f) => `  ${f}`).join('\n')}`);
    process.exitCode = 1;
  } else console.log('layout: no problems found');
}

await main();
