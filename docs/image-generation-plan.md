# Image generation and editing

Proposed implementation on `feat/image-generation-editing`. This is a design for review. The examples below describe proposed settings and tools.

## What should work

| User request | Expected behavior |
|---|---|
| “Draw a fox in a raincoat.” | The chat model calls the configured image model. A downloadable image appears in the transcript. |
| “Make this car red.” | The editor receives the uploaded photo and instructions. The original remains available. |
| “Actually, make it blue.” | The previous result becomes the source. The user can also pick the original. |
| “Put the person from the first photo in the second scene.” | Send both images in the stated order, with their roles spelled out in the prompt. |
| “Change the lettering on that one.” | Use an explicit selection. If several images fit, ask which one before spending money. |
| “What color is the car?” with a text-only model | Explain that the model cannot see the photo. Never invoke a paid edit to answer a visual question. |

Keep the chat model in charge of the conversation. The image provider receives only the image instructions, selected inputs and supported options. A text-only model with tool calling can delegate edits without receiving pixels.

## Starting point

The existing `generate_image` accepts a prompt, filename and size. `server/files/image_generation.ts` supports Images and chat-completions transports. `server/tools/output_tool.ts` saves one output and the transcript displays it. The model comes from `imageGeneration` in config. An empty model disables the tool. There is no settings editor for it.

Uploads live on messages and generated images live in outputs. The web attachment store and both send and edit paths in `server/routes/chats.ts` reject images for text-only models. `server/store/wire.ts` builds multimodal input from message images. All three layers need to agree on reference-only attachments.

## 1. Configure image models

Add **Settings → Models → Image models** beside the chat catalog. Admins can add, test, disable or remove an entry, select a default, and see which assistants depend on it. Reuse connectors and their secret handling. Keep the existing chat model's vision switch independent of image creation.

Proposed fragment for a deployment with a connector named `studio` and an illustrative provider ID:

```json
{
  "imageGeneration": {
    "defaultModel": "art",
    "approval": "edits",
    "models": [
      {
        "id": "art",
        "label": "Studio",
        "connector": "studio",
        "model": "provider-image-id",
        "api": "images",
        "enabled": true,
        "generate": true,
        "maxReferences": 3,
        "sizes": ["1024x1024", "1536x1024"],
        "qualities": ["standard", "high"],
        "formats": ["png", "webp"],
        "defaults": { "size": "1024x1024", "format": "png" }
      }
    ]
  },
  "assistantDefaults": { "imageModel": "art" }
}
```

- Treat option lists as capabilities declared for that deployment. Zero references disables editing. Keep optional controls hidden when support is unknown. Validate defaults against supported choices, connector existence, unique IDs, limits and enabled operations. Transparent backgrounds require explicit support and a compatible format.
- Read the existing flat `imageGeneration` as one generation-only entry. Preserve its original endpoint, size, approval behavior and disabled state. Leave files untouched on read. Convert on explicit catalog save and reject ambiguous mixed formats. Preserve code locks, revision checks, secret masking and unrelated config.
- Resolve each assistant's image model from its own choice, assistant defaults, then the workspace default. Omission inherits, explicit null disables. Ordinary chats use the workspace choice. Display the resolved label and distinguish disabled from unavailable. Fail clearly if a pinned entry becomes unavailable. Never silently reroute private images to a different provider.
- Use one shared definition for configuration, generated schema, editor draft, assistant JSON, import/export and `manage_assistant`. Provide explicit reset semantics for updates. Test round trips, including locked and read-only deployments. Expose only permitted labels and capabilities to non-admins.

## 2. Give the model safe references

Use two tools so existing grants for generation do not also grant permission to transmit uploads. Keep `generate_image` backward compatible. Add `edit_image` with required ordered references and the same optional output controls. Both use a single server-side dispatcher.

```json
{
  "prompt": "Keep the composition of image 1 and use the color palette of image 2.",
  "reference_images": ["img_a", "img_b"],
  "filename": "recolored",
  "size": "1024x1024"
}
```

1. Build a bounded reference list for the turn from explicit selections, current uploads, and recent eligible uploads and outputs in this chat. Present short handles, order, origin and safe display names as structured data. Treat filenames as untrusted text. Return a handle with each new image result, usable in the same turn.
2. Resolve a handle through the turn's allowlist and verify user scope, chat, source type, retained message or output, and access again before dispatch. Model arguments never contain raw bytes, file paths, remote URLs, database IDs or provider credentials. Never include screenshots, tool artifacts or search results implicitly.
3. Keep the mapping stable through retries and compaction within a run. Rebuild from authorized history on subsequent turns. Older images remain selectable from the transcript. On a fork or import rebuild against the new chat's copied records. Deletion, rewind or lost access invalidates a selection. Return a reselection message instead of substituting a similar image.
4. Validate count, MIME signature, dimensions and aggregate bytes before sending. Reuse normalized, metadata-stripped image data. Preserve aspect ratio and transparency where supported. Reject unsupported inputs and options before billing. A failed edit must never turn into prompt-only generation.

## 3. Make the flow visible

- Add **Edit image** to upload previews and generated image cards, including the viewer. Focus the composer with a removable source thumbnail. Support several ordered chips, keyboard reordering and touch controls. Show the selected image model and explain who will receive the images. Keep selections per chat and preserve them after a failed send.
- For a vision-capable chat model keep ordinary uploads working. Offer **For editing only** when the user wants only the image provider to receive pixels. For text-only chat models allow reference-only attachments when editing is available. Label them clearly. Persist this distinction through history, replay, model switching, backup and fork. Exclude their pixels from chat requests and context estimates, including summaries and auxiliary calls.
- Show progress, Stop, errors and explicit retry in the existing tool activity. Each success creates a new output card with preview, download and **Edit again**. Store the result once. Keep the original unchanged. A text-only model gets a success receipt and cannot claim to have inspected the result.
- Expose generation and editing separately in assistant tools and chat tools. Share controls and inherited labels between workspace and per-assistant settings. Provide a reason when unavailable, such as no configured model, missing permission or generation-only provider.

## 4. Dispatch, permission and cost

- Resolve eligible operations through `turnSetup()` for the menu, request, context meter and execution gate. Respect account image access, role restrictions, model tool support, assistant allowlists and chat exclusions. Add explicit role controls for creation and editing. Recheck before sending if policy or config changed mid-turn.
- Proposed workspace approval options are every call, edits only, and automatic. Default new deployments to confirming edits. Show destination, ordered previews, instructions, options and any known cost before dispatch. Bind approval to those exact inputs. Block unattended calls requiring confirmation. Cap calls per turn and apply existing budgets. A model cannot choose an arbitrary endpoint or grant itself access.
- Extend the Images adapter with file uploads to the edit operation. Extend the chat adapter with ordered image parts and text only for providers supporting this combination. Keep provider-specific translation out of tool definitions. Verify against the [OpenAI edit reference](https://developers.openai.com/api/reference/resources/images/methods/edit) and the [OpenRouter image guide](https://openrouter.ai/docs/guides/overview/multimodal/image-generation) when implementing each adapter.
- Apply cancellation and timeouts to upload, inference, download and storage. Validate returned images, bound streamed bytes and redirects, and prevent provider-returned URLs from accessing private services or carrying connector credentials. Preserve explicitly configured local connectors. Sanitize errors and logs. Avoid automatic retries after ambiguous provider acceptance.
- Record image operations separately from chat tokens in Usage. Include model, provider, operation, status, count and reported cost. Show unknown cost as unavailable. Distinguish estimates from billed amounts, including canceled calls. Correlate retries and reconnects to avoid duplicate charges or outputs. Avoid storing new copies of prompts or pixels in telemetry.

## Delivery and acceptance

| Order | Deliverable | Required evidence |
|---|---|---|
| 1 | Catalog, compatibility and shared settings | Old configs behave identically. JSON, schema, UI, role and assistant round trips agree. Disabled, locked, removed and restricted entries are covered. |
| 2 | References and permission checks | Two-user and two-chat isolation tests. Deleted, guessed, oversized and stale references fail before any provider request. Approval refusal and unattended runs send nothing. |
| 3 | Tool and provider adapters | Local fake providers verify exact bytes, order, options, auth isolation and returned MIME. Exercise both transports, malformed responses, timeout, cancellation and ambiguous failure. |
| 4 | Composer, transcript and follow-up editing | Exercise upload → edit → edit again → reuse original, multi-image selection, reload, compact, fork, rewind and backup restore. Assert no reference-only pixels reach chat providers. |
| 5 | Usage, docs and release checks | Verify attribution and unknown costs. Regenerate schema, document migration and permissions, run `npm test`, build the page, check affected layouts across sizes and remeasure transcript performance. |

Keep each increment usable with image generation disabled. Use synthetic fixtures in CI. A real-provider smoke test requires an explicitly selected test connector and budget. Defer masks, inpainting brushes, batch variants and provider-specific session continuation until the basic edit loop works reliably.
