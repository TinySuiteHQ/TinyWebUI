# Page performance

What the page costs a browser. The latest measurement comes first; the one below it is the baseline from the move to Vue 3 + Vite. A change to how the transcript renders or streams is worth measuring again the same way.

## Image usage in the transcript

On macOS with Chrome 159, `node layout/performance.js` measured 146,694 bytes
of initial JavaScript and CSS. Median open times for 100, 1,000 and 10,000
messages were 86, 81 and 77 ms. The 10,000-message fixture showed the live
reply indicator in 18 ms with zero long tasks. The fixture has image generation
disabled and measures the ordinary transcript.

## Image editing

On macOS with Chrome 159, `node layout/performance.js` measured 145,679 bytes
of initial JavaScript and CSS. Median open times for 100, 1,000 and 10,000
messages were 75, 77 and 81 ms. The 10,000-message fixture showed the live
reply indicator in 17 ms with zero long tasks. This measures the ordinary
transcript with image generation disabled.

## Reply usage summary

On macOS with Chrome 159, `node layout/performance.js` measured 141,664 bytes
of initial JavaScript and CSS before the change and 142,530 bytes afterward.
Other UI work was in progress in the same checkout, so the difference covers
both builds as a whole. Median open times for 100, 1,000 and 10,000 messages
went from 78, 82 and 81 ms to 82, 82 and 84 ms. The 10,000-message fixture
showed its live indicator in 34 ms with zero long tasks.

## In-conversation matches

On macOS with Chrome 159, `node layout/performance.js` measured the assistant
transcript before and after the search change. With the search bar closed,
initial JavaScript and CSS transfer rose from 133 kB to about 134 kB.

| Stored messages | Median open before | Median open after | JS heap before | JS heap after |
| --- | ---: | ---: | ---: | ---: |
| 100 | 73 ms | 78 ms | 10.70 MB | 10.71 MB |
| 1,000 | 80 ms | 74 ms | 11.87 MB | 11.89 MB |
| 10,000 | 76 ms | 77 ms | 11.87 MB | 11.89 MB |

The 10,000-message fixture showed its live reply indicator in 18 ms on both
builds, with zero browser tasks over 50 ms. Search uses browser text ranges
to paint matches, so opening search adds no wrappers to message text.

## Server-side history pages

The browser opens the newest 60 stored turns. Older pages load on navigation,
and image bytes travel separately from history JSON. In local headless Chrome
159 on macOS, the standard benchmark measured the following. First open is
the first trial in a fresh browser context. Reopen is the midpoint of the
two warm trials. The initial entry files can also be cold on the server for
the first fixture.

| Stored messages | First open | Reopen | Median of all three | JS heap |
| --- | ---: | ---: | ---: | ---: |
| 100 | 435 ms | 73 ms | 80 ms | 10.7 MB |
| 1,000 | 104 ms | 72 ms | 78 ms | 11.9 MB |
| 10,000 | 106 ms | 71 ms | 77 ms | 11.9 MB |

The initial JavaScript and CSS transferred 133 kB, including all JavaScript
preloads in the entry HTML. The 10,000-message thread showed its live reply
indicator 17 ms after Send, with zero browser tasks over 50 ms.

With `TINYWEBUI_BENCH_LONG=1 TINYWEBUI_BENCH_IMAGES=1 TINYWEBUI_BENCH_CONCURRENT=1`,
the 10,000-message fixture opened in 93 ms across three trials and used
13.5 MB of JS heap. The live indicator still appeared in 17 ms and there were
zero long tasks. The 95th percentile for eight simultaneous readers of the
latest history page was 24 ms over three batches. These runs used a local
fixture provider and disposable databases. Conversation-wide media, search,
and history confirmations are outside the opening measurement.

## Bounded transcript rendering

The local Windows Chrome 160 run of `node layout/performance.js` measured the
following initial opening times on disposable assistant threads.

| Messages in thread | Median opening time | Browser nodes | JS heap |
| --- | ---: | ---: | ---: |
| 100 | 285 ms | 6,600 | 10.9 MB |
| 1,000 | 342 ms | 7,796 | 16.8 MB |
| 10,000 | 1,180 ms | 7,812 | 65.0 MB |

The transcript renders at most 120 items at a time. The server still returns
the full history and the client replays it into memory. Initial entry assets
transferred about 101 kB.

## Assistant polish and Usage report

The local Windows Chrome 160 run of `node layout/performance.js` used disposable assistant
threads and a local model fixture. The Usage request selected one conversation and grouped its
requests by model. Times include reading the HTTP response and parsing its JSON. Usage shows
the median of five requests, and transcript reopening shows the median of three attempts.

| Messages in thread | Transcript reopening | Filtered Usage |
| --- | ---: | ---: |
| 100 | 317 ms | 69 ms |
| 1,000 | 1,189 ms | 71 ms |
| 10,000 | Timed out at 30 s | 238 ms |

The initial entry assets transferred 99.8 kB. For 1,000 messages, Chrome reported
60,597 nodes and 78.9 MB of JavaScript heap. The layout suite was running at the
same time, so use these timings as a local reference. Search and shared-media
navigation depend on the loaded transcript, so the existing 10,000-message reopening
limit applies to both.

## Chat hardening

`node layout/performance.js <main checkout> <pre-hardening checkout> .`
compares builds with the same local provider and disposable databases. Each
fixture has alternating user and assistant messages with Markdown. The
1,000- and 10,000-message threads retain the newest 100 messages in the
model's window. Chrome 160 on Windows measured three trials per build.
Times are medians, except for the context endpoint after the 10,000-message
browser timeout, which is a single sample.

| Metric | origin/main | Before hardening | Hardened |
| --- | ---: | ---: | ---: |
| Initial JS and CSS transfer | 92.6 kB | 96.8 kB | 97.4 kB |
| Initial JS and CSS decoded | 379 kB | 399 kB | 401 kB |
| Open 100 messages | 548 ms | 411 ms | 633 ms |
| Open 1,000 messages | 1,384 ms | 1,427 ms | 2,210 ms |
| 1,000 messages, DOM nodes | 55,580 | 56,099 | 56,100 |
| 1,000 messages, JS heap | 77.41 MB | 77.53 MB | 77.54 MB |
| Streaming JS | 10 ms | 11 ms | 11 ms |
| Streaming layout | 11 ms | 10 ms | 13 ms |
| Streaming style recalculation | 59 ms | 38 ms | 44 ms |
| Streaming renderer tasks | 318 ms | 275 ms | 278 ms |
| Streaming long tasks | 0 | 0 | 0 |
| Context preview, 100 messages | — | 6 ms | 9 ms |
| Context preview, 1,000 messages | — | 9 ms | 8 ms |
| Context preview, 10,000 messages | — | 147 ms | 9 ms |

The context improvement comes from reading the retained range from SQLite and
counting the omitted rows separately. The layout suite checks answer
position on each frame through late usage, completion and the saved
question's sequence update. It exercises light and dark appearance, reduced
motion, and a reader who scrolls away while the reply grows.

The 10,000-message browser case timed out after 30 seconds in all three
builds. Opening a transcript still loads and replays its full history. The
smaller threads also reopened more slowly on the hardened build in these runs,
with nearly identical node counts and heap sizes. Reversing the run order
still showed a difference at 1,000 messages, with medians of 1,670 ms on the
hardened build and 1,401 ms before hardening. The measured difference varies
with system load. Reopen timings include navigation, data loading and Vue
mounting, so this measurement does not isolate a cause.

## 2026-11-12: marked, chat titles, the queue

Measured `ef50921` (the "after" of the entry below) against `post-update-optimizations` after `1617979` (with the change below), the same way as below. The browser was Playwright's headless Chromium 158, driven from WSL Ubuntu with Node 22.23, so the absolute figures are not comparable with the table below (headless Edge on Windows); the two columns here are. Both builds used the current `node_modules`. Three runs per build, alternating.

Since the entry below, markdown is read by `marked` (CommonMark and GFM), because the hand-rolled reader kept getting the list shapes models write wrong. The other changes were chat titles, the message queue, error rows, the library dialog and the sidebar's menus moving onto `Popover`.

One problem turned up and was fixed: `marked` writes a newline after every block tag. Each one became a blank text node, 567 for this answer, which took the reopened chat from 2,001 DOM nodes to 2,563. `renderToken` in `core/md.ts` now drops them (text and code are escaped, so `>` and `<` with only newlines between them are always two tags).

| | `ef50921` | Now |
| --- | --- | --- |
| First load: JS and CSS sent (cold cache) | 84 kB in 3 files | 100 kB in 3 files |
| First load: JS and CSS decoded | 314 kB | 374 kB |
| First load: JS decoded | 215 kB | 272 kB |
| Streaming: JavaScript | ~42 ms | ~43 ms |
| Streaming: style recalculation | ~123 ms | ~131 ms |
| Streaming: layout | ~134 ms | ~145 ms |
| Streaming: all renderer tasks | ~1,220 ms | ~1,290 ms |
| Streaming: long tasks (over 50 ms) | 0 | 0 |
| Reopening the chat until its answer is on screen | ~265 ms | ~300 ms |
| DOM nodes, chat reopened | 2,001 | 1,993 |
| JS heap, chat reopened | 3.3 MB | 4.3 MB |

What the new reader costs: the 57 kB of JavaScript, in the first-load chunk because every chat needs it, and about 1 MB of heap (the library, plus the tokens `blocks()` keeps so a streaming answer is read again only from its last blocks). Streaming costs about 6% more. Reopening varied by ±40 ms between runs on this machine, so treat its difference as approximate. If first load matters more than the first answer, `marked` could be loaded only once a chat has text to show.

How: a Node script with `playwright-core` started each build's server in process (`start()` from `server/server.ts`, a fresh database, lexical retrieval) against a fake provider streaming the same 11 kB answer (30 sections, each a heading, a paragraph, a list, a code block and a table) in 40-character chunks every 12 ms. The CDP readings were as below. First-load files are those whose request started before the composer appeared, timed in the page by a `MutationObserver`, so the idle prefetch of the split pages that follows is left out. Reopening was timed from `about:blank` until the answer's last heading was on the page.

## 2026-11-10: compression, split pages, markdown block by block

Measured `c5369b2` (before) against the working tree with these changes (after), on Windows 11 with headless Edge at 1440×900. Both servers ran under WSL from their own fresh database, with the same fake provider streaming the same 11.7 kB markdown answer (30 sections, each a heading, a paragraph, a list, a code block and a table) in 40-character chunks every 12 ms. Three runs per build, alternating; they agreed within a few percent, and the table gives typical values.

What changed:

- **Compression.** The server compresses its own files (brotli at the strongest setting, or gzip; each made once and kept in memory) and JSON replies over 8 kB (at a fast setting, per request). It also stopped reading and hashing every file from disk on every request. And the year-long `immutable` cache meant for `assets/` now applies: a leading slash had kept every asset at `no-cache`.
- **Split pages.** The settings sections, Files, MCP and the file viewer are their own chunks (`web/src/app/lazy.ts`), fetched on first open or once the browser is idle, and mounted only once opened.
- **Markdown block by block.** `chat/Markdown.vue` renders one element per top-level block and reuses the HTML of the blocks already rendered (`renderBlocks` in `core/md.ts`). While an answer streams, a frame re-renders the block being written, and the DOM of the finished ones is left alone.
- **Off-screen turns.** Finished turns and questions use `content-visibility: auto`, so a long chat's layout and paint scale with what is on screen.

| | Before | After |
| --- | --- | --- |
| First load: JS and CSS sent (cold cache) | 444 kB in 2 files | 82 kB in 3 files |
| First load: JS and CSS decoded | 444 kB | 306 kB |
| First load: JS decoded | 347 kB | 210 kB |
| Streaming: JavaScript | ~56 ms | ~47 ms |
| Streaming: style recalculation | ~430 ms | ~111 ms |
| Streaming: layout | ~720 ms | ~111 ms |
| Streaming: all renderer tasks | ~2,510 ms | ~900 ms |
| Streaming: long tasks (over 50 ms) | 0 | 0 |
| Reopening the chat until its answer is on screen | ~167 ms | ~135 ms |
| DOM nodes, chat reopened | ~5,700 | ~2,170 |
| JS heap, chat reopened | 3.4 MB | 2.9 MB |

Most of the DOM that went is the settings sections, Files and MCP, which were mounted hidden from the start. Streaming used to replace the whole answer's DOM every frame, so style and layout grew with everything already written; now they follow the block being written.

How: a PowerShell script drove headless Edge over the Chrome DevTools Protocol (`Performance.getMetrics` before and after the turn, `HeapProfiler.collectGarbage` before memory readings, a `longtask` PerformanceObserver). First-load figures are Resource Timing's `transferSize` and `decodedBodySize` for scripts and stylesheets after `Network.clearBrowserCache`, read when the composer appeared (before the idle prefetch of the split pages). The before build was the commit's `git archive`, built and served on its own.

## 2026-11-08: plain JS against Vue

Measured `main` at `05f50a0` (the plain-JS page) against `53e80bb` (the Vue page), on macOS 27.2 with Node 26.10 and Chromium (Playwright) at 1440×900.

### Results

#### Download

| | Plain JS | Vue |
| --- | --- | --- |
| Page code (JS, CSS, HTML; no themes or icons) | 384 kB in 32 files | 351 kB in 3 files |
| Gzipped | 120 kB | 106 kB |
| Requests to open a chat | 42 | 12 |

The Vue page is smaller although it carries the Vue and Pinia runtime: it is minified, and the plain-JS page was served as commented source. The server sent files uncompressed then (it compresses them since 2026-11-10); a reverse proxy that gzips got the second row.

#### Opening a long chat

A chat of 15 turns (43 stored messages, 246 kB of text: long answers with headings, tables and code, and web searches with their tool results).

| | Plain JS | Vue |
| --- | --- | --- |
| Until the chat is on screen | ~203 ms | ~115 ms |
| DOM nodes | 7,213 | 3,744 |
| Layout | 58 ms | 14 ms |
| Style recalculation | 16 ms | 11 ms |
| JS heap | 2.6 MB | 5.1 MB |

The DOM is half the size because the activity drawer (reasoning, tool calls and their results) mounts nothing until it is opened. The plain-JS page could not open a chat from the address, so its time includes a click in the sidebar; read the two times as approximate.

#### Streaming an answer

The same 2.2 kB answer, streamed over about 6.3 s, into the chat above.

| | Plain JS | Vue |
| --- | --- | --- |
| JavaScript | 139 ms | 26 ms |
| Style recalculation | 238 ms | 149 ms |
| Layout | 198 ms | 198 ms |
| All renderer tasks | 1,180 ms | 1,185 ms |
| Long tasks (over 50 ms) | 0 | 0 |

Events are applied once per animation frame instead of once per token, which is where the JavaScript time went. Layout and paint dominate either way, so total renderer time is unchanged: streaming was cheap before and still is.

#### Server

About 130 MB resident for both, at idle with no MCP servers. The server barely changed in the port.

### The trade-off: JS memory

The Vue page holds more JavaScript memory:

| | Plain JS | Vue |
| --- | --- | --- |
| Empty chat | 1.8 MB | 3.1 MB |
| Added by the chat above | 0.75 MB | 2.0 MB |

The first row is the Vue runtime. The second is the transcript kept as data (`web/src/model/turn_model.ts`): every answer and tool result is held as text in the model, where the plain-JS page kept most of it only in the DOM. DOM memory is not part of the JS heap, and the Vue page has about 3,500 fewer nodes for this chat, so the total is likely closer than the heap suggests; that total was not measured.

If memory per chat matters, the first things to try:

- keep tool results out of Vue's reactivity (`markRaw`): they are only read when a step is opened;
- drop the rendered markdown of settled answers that are off screen.

### How it was measured

- **Provider:** a fake OpenAI-compatible endpoint that streams fixed text, so both builds receive identical answers at identical pace and no API is billed. The long chat itself was produced once against a real model and copied, so both builds open the same rows.
- **Servers:** each build on its own copy of that database (`TINYWEBUI_DB=<copy>`), with no MCP servers and lexical retrieval. The older build ran from a `git worktree` of `main`.
- **Readings:** Chrome DevTools Protocol `Performance.getMetrics` (`JSHeapUsedSize`, `Nodes`, `LayoutDuration`, `RecalcStyleDuration`, `ScriptDuration`, `TaskDuration`). The page was loaded from `about:blank`, `HeapProfiler.collectGarbage` ran before each memory reading, and streaming figures are the difference between readings taken just before sending and just after the turn ended. Long tasks came from a `PerformanceObserver` for `longtask`.
- **Repeats:** opening was measured four times and streaming twice per build; repeated runs agreed within a few percent, and the tables give typical values.
- **Download:** file sizes of the served page code, raw and `gzip -9`; request counts from the Resource Timing API.
