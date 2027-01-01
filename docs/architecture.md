# Architecture

How TinyWebUI fits together, what it is built to survive, and how its pages
are laid out. [AGENTS.md](../AGENTS.md) is the file-by-file map and the
checklist for where new code goes; this page explains the shape behind it.

## The pieces

```
browser ── page (Vue, web/) ──HTTP/SSE──▶ server (Node, server/) ──▶ SQLite (one file)
                                              │
                                              ├──▶ the model API (any OpenAI-compatible endpoint)
                                              └──▶ MCP servers (tools)
                      shared/ ◀── imported by both sides
```

- **The server** is TypeScript that Node runs as is. `server.ts` wires
  everything; nothing else does.
- **The page** is Vue 3 built into `dist/`. The server serves it under a strict
  content security policy: only its own scripts, no inline code.
- **`shared/`** holds what both sides must agree on: the stream events, the
  feature names, the setting values, the wording the server writes and the
  page recognises (attachment notes), and the shapes of the API replies both
  read (`shared/api.ts`).

### A turn, end to end

1. The page posts the message to `/api/chat`. The route stores it, then hands
   the chat to `chat/runs.ts`, which keeps the turn running whether or not
   anyone is watching.
2. `chat/llm.ts` builds what the model sees: the stored history, trimmed by
   compaction, plus the system prompt, the folder's instructions and the
   person's own. The model-facing core in `harness/` runs the loop: it calls
   the provider, streams the reply, and runs tool calls through MCP. Calls
   in one model round run concurrently when every one of them may; a write or
   stateful tool keeps the batch sequential. Whether a call may overlap others
   and whether it asks first are separate: all are approved before any runs.
3. Every event is stored as it happens and also broadcast. A viewer that
   arrives late (a reload, a second tab) replays the turn from the start and
   then follows it live. The page turns events into the transcript with one
   pure reducer (`web/src/model/turn_model.ts`). Stored history replays
   through the same reducer, so a reloaded chat looks exactly like the live one.

Each chat keeps the model it runs on: the one its first turn used, or one
picked while it is open. A pick elsewhere, or a new default, never moves it.
While the model is still enabled and the person's role still allows it, the
chat stays on it; otherwise it falls back to the person's default.

### Which tools a turn gets

Each choice has one place, and each can only narrow the one before it:

| Decided on | What it decides | For whom | Kept in |
| --- | --- | --- | --- |
| The MCP page | Which servers exist and are on | Everyone | `mcp.json` |
| The MCP page | Which tools are on, and when they ask first | Everyone | `tinywebui.config.json` |
| People & roles | What a role may use | The role | `tinywebui.config.json` |
| Models | Which servers a model has: all, some or none | The model | `tinywebui.config.json` |
| An assistant | Which tools and servers the persona has | Its threads | The assistant |
| The composer's Tools menu | What this conversation leaves out | One chat | SQLite |

`turnSetup()` in `server/chat/runs.ts` applies them once. The request, the
servers' instructions, the context meter, the Tools menu, queued messages and
scheduled runs all use its answer, so the meter weighs what is sent and a
server with no tools left adds nothing to the prompt. A call to a tool that
was left out is refused before approval is considered, even by its full name.

A chat stores only what it leaves out. A tool added later is therefore there
from the start, a server that is down keeps its choices for when it is back,
and a server switched off remembers which of its tools were off. A fork starts
with a copy; a backup carries it. A chat with no message yet keeps its choices
in the page and sends them with the first one. A change counts from the next
turn, and nothing is sent, queued, asked again or forked in that chat until it
is stored: if the save fails, the message goes back into the box and says why,
rather than run with a tool the person switched off.

### Changing MCP servers

The MCP page's form, its JSON editor and the model's `manage_mcp` tool all
write the same `mcp.json`. The form changes only the fields it shows and keeps
the rest. Credentials leave the server masked, and a mask that comes back
means "as it was"; `${NAME}` references are shown and kept as written. A
save from the page names the version of the file it started from, and is
refused if the file has changed since, until the person says to go ahead. Only the servers whose
entries changed are reconnected, so work on the others goes on. A test starts
the server as described, lists its tools and stops it, without saving; for a
local server that means running its command on this machine, which the dialog
says. An `mcp.json` set in code stays read-only.

### Context estimates and request limits

A turn uses the configured model window or a recent endpoint report. A
server-side probe runs in the background when a turn starts, so scheduled
work discovers the window too. The first turn uses configured limits while
the probe runs. The meter and the turn share the request estimate, including
tools, retained messages, and the reply allowance. Each outgoing round is
checked against a known window. The estimate is approximate, and an oversized
request keeps the original transcript and asks the person to adjust the input,
tools, reply allowance, or model.

### Unread replies

SQLite records finished replies and automation results as deliveries.
The browser posts a `through` delivery ID to
`POST /api/chats/:id/read` when the finished reply has rendered at the bottom
of a visible conversation. A newer delivery stays unread when an older one
is acknowledged. Polling reconciles the views across tabs, and sidebar totals
include chats outside its recent list. Rewinding a chat removes deliveries
whose messages were removed. The upgrade preserves existing unread counts.

### Assistants

An assistant is a persona someone talks to in a messenger thread of their own:
Tiny is built in, and people make their own (on the page, from a file, or by
asking the model through `manage_assistant`). A thread is an ordinary chat
underneath, run by the same loop. What an assistant changes is decided in one
place, `server/assistant/assistant.ts`, from its definition:

- **Who it is.** Its persona is added to the system prompt.
- **What it may use.** Only the tools and MCP servers it names, out of what the
  person may use. The harness's own tools always stay.
- **When it asks.** Workspace ask-all, explicit always-ask tools and role requirements apply
  to every assistant. An assistant's preset sets the other calls. Every
  assistant, Tiny included, follows the workspace's rule unless its own says otherwise,
  and a preset goes by what a tool declares, never by its name.
- **What it remembers.** The person's shared memory, its own, or none. See below.
- **What it can look up, and who can look it up.** See below.
- **How it answers.** With progress updates on (Chat behaviour), what it says
  beside its tool calls while it works arrives as messages of their own, as a
  person texts "on it"; off, it folds into the work. After the work,
  one more request without tools turns a report-shaped answer into the short
  message the person reads. The full answer stays stored, folded into the
  activity.
- **When it speaks first.** A daily check-in is an ordinary automation in the
  thread. When there is nothing worth saying, it answers `NOTHING_TODAY` and
  stays out of sight.

A definition from outside (the page, a file, the CLI, the model) is checked
field by field in `assistant/definition.ts` before it is stored, and an unknown
field is named rather than dropped. An assistant shared with everyone takes
permission to change the workspace; deleting one keeps its threads as
ordinary chats, as private as they were, unless the person deleting it also
deletes their own conversation with it.

### Assistant defaults

Admins can edit **Settings → Assistants** or set the same defaults in
`tinywebui.config.json`. For example, this fragment sets a daily check-in
for new threads with custom assistants.

```json
{
  "assistantDefaults": {
    "modelSettings": { "temperature": 0.3, "maxTokens": 512 },
    "tools": ["create_file"],
    "approval": "ask-all",
    "memory": "none",
    "checkIn": { "time": "14:20", "prompt": "Review drafts" }
  }
}
```

Omitted fields inherit, including individual model parameters. The model
name and reply options still use `assistantModel`, `assistantReplyPass`,
`assistantNoEmDashes` and `assistantScreenshots`. Tiny uses `assistantCheckIn`
for its own schedule. Changing defaults leaves existing automations alone.
Conversation visibility stays with each assistant. **Show work** is a
personal preference saved in the browser.

On an assistant, `tools: null` allows all permitted tools, `tools: []` keeps
only the basics and `checkIn: null` disables check-ins. To restore inheritance
in an assistant PATCH, send `"inherit"` for tools, imageModel or checkIn and `null` for
other optional settings. In JSON files, omit the field.

### Model settings for one assistant

In the assistant editor, **Model** sets the catalog ID and optional overrides.
The same fields go in an exported assistant JSON file. For a shared assistant
managed by `tinywebui.config.json`, add a stable `id` and put the definition
in `assistants`. For example, with a catalog entry named `fast`, the entry looks like this.

```json
{
  "assistants": [
    {
      "id": "editor",
      "name": "Editor",
      "model": "fast",
      "modelSettings": {
        "temperature": 0.2,
        "maxTokens": 1200,
        "maxToolRounds": 4,
        "thinking": "low",
        "cacheMode": "auto",
        "cacheTtl": "5m",
        "reasoningReplay": "auto"
      }
    }
  ]
}
```

Omit any setting to inherit it. Overrides follow the assistant when the model
changes. Role settings take priority. A model that does not offer the requested
thinking level uses its own default. The assistant prompt adds to the system
prompt. Connections, provider request fields and model capabilities stay in
the workspace catalog.

A PATCH replaces `modelSettings` as a group. Send `"modelSettings": null` to
reset the group while keeping the selected model.

### What an assistant remembers

`memory` in its definition says which long-term memories it uses. A server
counts as a memory server when it is the bundled TinyContext or marked
`"memory": true` in `mcp.json` (`isMemoryServer()` in `config/bundled.ts`).

- **`shared`** (the default): it connects as the person, like any chat.
- **`own`**: per-person servers see it as a separate identity of the same person
  (`personaPrincipal()`). A no-login install's TinyContext runs over stdio and
  takes no identity, so there the assistant gets a process of its own with its
  own database under `mcp/tinycontext/assistants/`; the person's `memories.db`
  is not moved. `McpHub.keepsApart()` says whether a server can do either. One
  that cannot is used as shared, and the dialog says so.
- **`none`**: `turnSetup()` offers it none of the memory servers' tools.

Its own memories are looked through and deleted on its own connection
(`/api/assistants/:id/memory`, `assistant/memory.ts`). That path refuses a server
that cannot keep the assistant apart instead of falling back to the shared store,
since the request may be to delete. Deleting an assistant asks what happens to
its memories when it has some. Kept ones stay on the server, but nothing uses or
shows them. If deleting them fails, the assistant is kept so it can be tried again.

### Which conversations a model may read

An assistant decides what it can look for, and each conversation determines
whether it can be found. A read needs both, so letting one assistant search the
others never overrides another's privacy.

- **Looking:** `chatSearch` in an assistant's definition (ordinary chats, on by
  default; other assistants, off). For ordinary chats, the workspace's
  `chatSearchAssistants`, off. `searchAccess()` in `assistant/chat_access.ts`
  turns these into one answer in `turnSetup()`, and every tool that can show
  another chat reads it: `search_chats`, and `manage_automation`, whose list
  would otherwise carry a private thread's check-ins out.
- **Being found:** `chats.search_as`. A live thread's follows its assistant's
  `searchable` (off by default). It is on the chat rather than looked up through
  the assistant so that it outlives the assistant, and forks and backups carry
  it. Closing an assistant closes the forks taken from it too.

The filter is in the SQL both halves of the search share, so nothing private is
ranked and then dropped. It limits models only: a person's own search finds
everything they have. A `manage_assistant` call that names any of this, or
memory or tools, asks every time, even under "always allow".

This is not isolation. What a model already copied into an answer, or saved to
shared memory, stays readable there after search access is taken away.

### Tool references

`read_document` can omit the ID for a single document attached to the current
message. Multiple attachments require an explicit ID. Compacted results carry
a short reference for `expand_context` and the full ID for disambiguation.
Forks and imports update both to point at the new chat's copy.

Tasks, assistants and automations accept either a returned `ref` or the full
ID in the `id` field. References stay stable when lists reorder and resolve
only within the chat or account. A task batch updates all requested items
together. Deleting an automation requires approval each time. Unattended
runs can pause an automation instead.

### Image generation and editing

The [image model settings](image-models.md) describe the formats and limits.
`shared/image_models.ts` defines the catalog and its option lists. The admin
editor, schema, assistant settings and per-turn tool definitions use those
same fields. `turnSetup` resolves the image model independently from the
conversation model. It builds a short list of eligible sources for this
turn. Uploaded images marked for editing only never enter the chat model's
multimodal content. Their handles are scoped to this conversation.

`server/tools/image_tool.ts` binds approval to the operation, source order,
options and destination. The executor checks access before dispatch. The
adapter in `server/files/image_generation.ts` gets the selected bytes and
returns a raster. It never needs the transcript. Generated images are normal
outputs and billed operations use auxiliary usage rows.

### What the model makes

`create_file`, `generate_image` and `edit_image` store a file in the chat (`outputs`) and
answer with a note naming it. The model reads the note as the result of its
call; the page finds the same note and draws a card under the answer. Nothing
the model wrote runs on the app's origin: a page it wrote is shown as its
source, an SVG is served with a policy that runs nothing, and a download is an
attachment. A generated image is kept only if its bytes are an image, whatever
the provider says it sent.

The links to the pages a reply used get their sites' icons. Every person's
page reads them, so only the bundled TinySearch may supply them, or a server
its admin marks `siteIcons: true`.

### Pictures from tools

A tool's picture goes where its MCP `audience` says (`callOnce` in
`server/mcp.ts`). A picture for the person, such as a browser screenshot, is
shown live on the page and never reaches the model. A picture for the model
reaches it differently from an image a person attaches: it is never stored.
The loop keeps the newest pictures of the run (`runAgentLoop`), and each
request carries them as its last message, after the rolling cache breakpoint
(`pictureTail` in `harness/provider.ts`). A newer picture replaces the old one
there, so nothing a cache holds ever changes, and the picture of a page that
moved on is not paid for again. The tool's text gets one fixed line,
`[The tool returned a picture.]`, the same whichever model reads it. A model
whose entry takes no images is never sent a picture. One that refuses them
anyway has them dropped for the rest of the run, like a knob the provider
refuses, and the turn goes on from the text.

A picture the image model made takes the same way to the chat model, when
`imageGeneration.showResults` is on. One made from an **Editing only** upload
never does, since the person kept that photo from the chat model.

### Images people attach

An image goes to the model as the picture and nothing more. The browser
prepares it first (`web/src/core/image_prep.ts`): it turns a phone photo the
way up it was taken, scales it so its longest side is at most 2048 px (what
vision models read; they scale anything larger down themselves), and encodes
it again, which drops the camera's metadata. A 48-megapixel photo leaves as a
few hundred kilobytes instead of being refused for its size. A HEIC the
browser cannot decode (outside Safari) is converted by the server and comes
back through the same steps.

The server does not rely on that. Every uploaded image is identified by its
bytes, never by the type it was sent with, and its container is rewritten
without metadata (`server/files/image_metadata.ts`): EXIF, XMP, comments,
text chunks, and whatever a phone appends after a JPEG's end, such as a motion
photo's video. Only a JPEG's orientation is kept, so it still shows upright.
The pixels are not touched, and an image that cannot be read through to its
end is refused rather than forwarded. Images stored before this existed were
cleaned once, at the first start that had it. There is no setting to turn it
off: nothing a model needs is in what it removes.

### Who may do what

The route table is also the permission table. Each route declares the feature
it needs, and a route without that decision does not compile. Every read of
someone's data names whose data it is (a scope). A read that forgets to throws,
so it cannot fall back to seeing everyone's.

### Where data lives

All SQL is in `server/store/`, one file per area: chats, messages, documents,
usage, automations, users, assistants, outputs and the rest. An area that needs another's data calls that area,
never its tables. Configuration lives in files rather than the database:
`tinywebui.config.json` for the deployment's shape, and the owner-only
`tinywebui.secrets.json` for keys.

A person's data leaves and comes back as a backup file (`server/transfer/`):
their chats with tool output, usage and the model each ran on, the files and
images the model made in them, their own assistants, folders, automations and
preferences. Uploaded files are not included: the person has their own copies.
Import never overwrites anything. A chat already there is skipped, so
importing the same file twice changes nothing; the model's files come in
under new ids, with the notes that name them rewritten.

## What it survives

| When this happens | It does this |
| --- | --- |
| The server restarts mid-turn | The transcript so far is already stored. The history is repaired before the next request (a tool call left without its result). Queued messages persist; open questions expire; automation runs are recovered. |
| A stored value is damaged (a bad import, a disk error, a hand edit) | JSON columns are read with `parseColumn()`. A value that does not parse, or has the wrong shape, is left off; the chat still opens, still counts in Usage, and still takes a new turn. |
| The model provider goes quiet | A request silent for 5 minutes (`$TINYWEBUI_STREAM_STALL_MS`) is given up. Before the reply starts, it is retried; during the reply, the turn ends with an error, so the chat (or an automation nobody is watching) is never stuck. |
| A promise somewhere rejects without being awaited | It is logged as a bug and the server keeps running, instead of ending every turn and stream with it. |
| The server crashes or the disk fills while saving settings | Config, secrets and MCP files are written to a temporary file, then renamed over the old one. Each is replaced whole or not at all. |
| Two people (or a person and the config file) change settings at once | A Save sends only the keys that page changed. If someone else changed the same key in the meantime, the page names it and asks for a second Save before overwriting it. |
| The browser loses the stream | The page reopens the chat from the store and follows the turn again. |

## Page design

The page is a working tool, so it is laid out for finding a setting and
reading a number, not for looking busy.

### Settings: one setting per row

Each settings page is a column of rows. A row is one setting: its name and
one line on what it does (its unit, its range, what 0 means) on the left, and
its control on the right. Rows are grouped into plain sections with a heading,
split by a rule, not boxed into cards. Reading down the left edge lists every
setting on the page, the way system settings do.

Why this shape:

- **A name is next to its control.** In the older layout (two fields to a
  row, help text under each, every group in its own card), the eye had to
  zigzag across the page and the cards took more space than the settings.
- **Every setting looks alike.** A new setting is the same `<label>`, control
  and `<small>`, so there is nothing to design per page. The CSS does the
  layout, and on a phone the rows stack.
- **Groups follow what people come to change.** The most-changed group comes
  first, and rarely changed settings go last. A group of one setting is
  merged into its neighbour.
- **Save appears only when there is something to save.** The pages that share
  the settings draft (Models, Model defaults, Chat behaviour) show a bar at
  the foot with Discard and Save changes, only once something is edited. A
  Save that is always visible says nothing about whether anything changed. A
  page that saves on its own (Account, Appearance, Data) puts its button under
  the fields it saves.

The exact rules (class names, when a row may span the width) are in
[AGENTS.md](../AGENTS.md#page-design).

### Reports: totals, then detail

The Usage page reads from the top down:

1. A row of totals.
2. Usage over time: the one part you can drill into, by year, month and day.
3. Breakdowns in plain tables (numbers right-aligned).
4. Diagnostics, folded away until asked for: where the tokens went, and why
   the cache missed.

Charts use a fixed, colour-blind-checked palette (`--chart-1` to `--chart-8`),
never the theme's accent or its error red. A theme can make the accent black,
and red reads as "something is wrong".

### Screen sizes: the room, not the window

People use the page on phones, laptops and in narrow places like an editor's
preview pane. A layout that measures only the window gets the in-between sizes
wrong. Above 720px the sidebar takes 256px, so a 780px window leaves the chat a
column narrower than a phone's, yet it still got the desktop layout: a table's
fixed columns crushed its names, and menus hung off the bottom of the window.

So there are two kinds of size rule, and each has its own tool:

- **The device and the shell around the content** are `@media`, at two
  widths. Below 720px the sidebar becomes a drawer, and settings and the file
  viewer go full screen. Settings then shows one screen at a time: its list of
  sections, grouped, then the section picked with a way back. A strip of tabs
  scrolling sideways hid most of them (Models was the sixth, out of sight). Below 640px, or on any touch screen, buttons grow to
  44px and the composer's menus become a sheet along the bottom.
- **Everything about how much room the content has** is `@container`. Each
  place content is laid out in is a size container: the chat column (`main`),
  the sidebar, Files and MCP, and the settings section beside its rail. A rule
  there asks how wide its own page is, so it holds in a narrow window, beside a
  wide sidebar, or with the sidebar collapsed, without knowing which. The
  widths are few and named (narrow, compact, and what the chat's rails need
  beside the reading column), so pages break at the same points.

A size container is also the frame for anything fixed inside it, so the phone
menu sheet renders under `body` (a Vue `Teleport` in `ui/Popover.vue`).

Every menu is the one `Popover`. It measures the room it has against the
window and against any box around it that clips or scrolls (the sidebar's
list, the transcript), opens on the side with room, caps its height and
scrolls inside itself. A menu placed by CSS alone ("always below") was how the
last chat's menu opened off screen. The shell clips (`overflow: clip`) rather
than hides: the browser can still scroll a box that hides its overflow (to
show a focused item), and that slid the whole sidebar up out of place.

Two checks hold this. `npm test` reads the stylesheets and fails on a width
`@media` that styles content, a container width off the list, or a page host
that isn't a container. `npm run test:layout` opens the app in Chrome at
phone, phone-landscape, editor-pane, tablet, laptop and desktop sizes, with the
sidebar open, collapsed and dragged narrow. At each size it opens every page,
menu and dialog, and fails on anything past the window's edge, a menu spilling
out of its box, a box scrolled although nobody can scroll it, table headers on
top of each other, or a rail over the transcript. It needs Chrome, so it is
not part of `npm test`; run it before shipping a change to the page.

### One of each

- **One order in the sidebar:** New chat; a Chats | Assistants switch that
  says which list shows (it is not a page, so it is never "selected" beside
  one); the list; and at the foot the pages about your own things, Files and
  MCP, over your account (settings, log out). When Assistants, Files and MCP
  were rows in one nav, two of them could look selected at once. The account
  row names the person by display name, or the email's local part when there
  is none; its menu says the whole address. A display name decides nothing.
  The files' (`access.displayNames`, by email) wins and locks the field under
  Account; without one it is the person's own (local accounts) or the
  provider's (gateway, OIDC), which the files never overwrite.
- **One control per job in the composer:** the paperclip attaches (files,
  images, a photo, files from earlier chats), Tools switches what the model
  may use and says how many are on, and the chip picks the model. One `+`
  holding all of it hid the tools behind the attachments.

- **One header per panel, and only a header:** the title, sub-page tabs where a
  page has them, a save status and the close ×. The title matches the panel's
  entry in the rail. What the page itself does (a filter, its main action)
  opens its body, in a toolbar as wide as the content, so the bar along the top
  reads the same on every page.
- **One file viewer:** images and files open over the app (`FileViewer`,
  driven by `stores/viewer.ts`), never in a new tab:
  - an image at full size;
  - a PDF in the browser's own viewer, framed (that one response may be framed
    by the app itself, and only by it);
  - any other file as the text the model reads, with the original one
    Download away.

  The arrow keys step through the chat's other files.
- **One voice:** sentence case, no capitals or monospace for headings, money
  as money (`$0.0012`). A missing value is shown as `—`, with the reason given
  once in a note, not repeated on every tile.

## Transcript history

The page opens the newest 60 stored turns and requests earlier or later pages
by message sequence. Pages begin at a question so replay can keep tools,
reasoning, and replies together. While a run is in progress, the server sends
the history through the run's starting sequence and the page follows its live
events. The original chat detail response is available to clients that omit
pagination parameters.

Each page carries image references. The browser requests bytes as needed
through the owning chat. The outline and artifact rail read separate metadata.
Conversation-wide search, shared links, and edit confirmation load the stored
transcript on demand, with image references. Model context, exports, and backups
continue to use their existing storage paths.
