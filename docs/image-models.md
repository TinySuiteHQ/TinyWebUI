# Image models

A chat model that can call tools can ask a separate model to make a picture.
The chat model can also delegate edits when it has no vision support.

## Set up a model

1. Open **Settings → Models → Image models**. Choose **Add image model**.
2. Select an existing connection, give the entry a stable catalog ID and choose **Find image models**, or enter the model ID your provider expects. Use **Test connection** to check reachability without buying a generation. This does not verify the model or its editing capability.
3. Choosing a listed model fills in the request format, image tools and **Maximum source images** where the provider states them. Check them, or set them yourself for a model ID you typed: choose the request format from the table below. A new entry starts as **Generate and edit** with one source image. Choose **Generate only** if the model cannot edit, or raise **Maximum source images**, up to eight, if it takes more.
4. Under **Output options**, list only values the endpoint accepts. Blank lists leave the decision to the provider. Choose a default image model and approval rule, then save.

| Request format | Generation | Editing |
|---|---|---|
| Images · multipart edits | JSON to `/images/generations` | Files to `/images/edits` as `image` or ordered `image[]` parts |
| Images · JSON references | JSON to `/images/generations` | Same endpoint with ordered `input_references` containing inline data URLs |
| Chat completions | `/chat/completions` with image and text modalities | Same endpoint with text and image content parts |

Use a connector base URL that already includes the API prefix. For instance, the
[OpenAI Images API](https://developers.openai.com/api/docs/guides/image-generation)
accepts multipart edits. The [OpenRouter Images API](https://openrouter.ai/docs/guides/overview/multimodal/image-generation)
supports the JSON references format. Many of its image models accept only that
format and answer chat completions with HTTP 404. Verify the supported operations and fields
for your chosen model. Compatible endpoints differ.

## Use it in a chat

Ask for a picture, or attach a photo and describe the changes. Choose
**Editing only** to keep that attachment's pixels out of the chat model's
input. Text-only chat models use this mode automatically. The chat model
still receives source handles, labels and your instructions. The editor gets
the prompt and selected images. With more than one selected source, use
**Move earlier** to arrange them before sending.

For edits, TinyWebUI automatically supplies all **Editing only** uploads
from the current message in the order shown. Otherwise, an edit can omit
`reference_images` when there is one current upload or just one available
image in the chat. With several possible sources and no such default, the
tool requires explicit handles. Check the source previews before approving.

To change a picture, describe the edit in the same conversation. To pick an
exact one, use **Edit image** under an upload, or open any picture and use it
there. Each edit creates a new file. The viewer opens the full image and offers
Download. Clicking **Edit image**
stages a copy as an attachment, subject to the normal upload preparation
and size limits. Use a conversational follow-up to target a recent original
without that preparation.

The chat model does not see the pictures it makes unless you turn on
**Settings → Chat behaviour → Show results to the chat model**. A chat model
that takes images then sees each result during the turn that made it, so it can
describe it or point out a mistake. This adds image tokens to the rest of that
turn and sends the picture to the chat model's provider. Results over 5 MB are
not shown. Nor are edits of an **Editing only** image, or edits of an earlier
result in a chat that has one. **Edit image** attaches its copy as Editing only,
so turn that off on the attachment if the chat model should see the outcome.

New catalogs ask for approval on edits by default. Check the destination,
previews and instructions before allowing a request. Automatic approval
allows the model to select recent images from this chat without a prompt.
Unattended runs cannot edit images. Stop cancels the local request. The
provider may still charge for work it already accepted. If generation fails,
check the result before explicitly asking again. The app limits image calls
to four per turn. **Settings → Usage** includes image request counts,
failures, cancellations and any costs the provider reports.

## Configure through JSON

This example assumes an existing connector named `studio`. Replace the provider
ID and example capabilities with values for your deployment.

```json
{
  "imageGeneration": {
    "defaultModel": "art",
    "approval": "edits",
    "models": [
      {
        "id": "art",
        "model": "provider-image-id",
        "label": "Studio",
        "connector": "studio",
        "api": "images",
        "enabled": true,
        "generate": true,
        "maxReferences": 3,
        "sizes": ["1024x1024", "1536x1024"],
        "qualities": ["medium", "high"],
        "formats": ["png", "webp"],
        "transparency": true,
        "defaults": { "format": "png", "quality": "medium" }
      }
    ]
  },
  "assistantDefaults": { "imageModel": "art" }
}
```

- The three API values are `images`, `references` and `chat`. For the latter two, `aspectRatios` and `resolutions` permit values such as `16:9` and `2K`. Use `aspectRatio` and `resolution` in defaults, or use a pixel `size`. Transparent backgrounds require a compatible format.
- Approval accepts `all`, `edits` or `auto`. Existing single-model configurations remain generation-only. Use **Convert to catalog** and save to migrate. Keep credentials on the connector.
- `showResults` (`true` or `false`, off by default) shows results to chat models that take images. It needs a catalog.
- For assistants, the individual `imageModel` takes priority over `assistantDefaults.imageModel`, then `imageGeneration.defaultModel`. Omit to inherit, set null to turn off, or send `"inherit"` in an assistant PATCH to remove an override. A missing or disabled selection leaves the tools unavailable.
- Grant roles `image-create` for generation, and both `images` and `image-edit` for edits. Roles with explicit feature lists need the relevant grants. The assistant and chat must allow `generate_image` and/or `edit_image`. The chat model must allow tools.
- The total source limit is 20 MB per request. Images must be PNG, JPEG, GIF or WebP within 16,384 pixels per edge and 64 million pixels. Individual providers can impose tighter limits. Outputs are limited to 20 MB. A remote output link must be on the configured origin or a public HTTPS address on the standard port with IPv4 connectivity. Redirects are refused.
- For a single unchanged source, supported endpoints can return opaque edit state for the next edit. The server keeps at most 32 entries in memory, scoped to the chat, owner, catalog entry and image bytes. Restarting or replacing the configuration clears continuity. Ordinary image editing works without state. Backups preserve generated files but omit uploaded photos. Reattach a missing original after restore.
