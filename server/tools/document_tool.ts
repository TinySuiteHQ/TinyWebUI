import { splitAttachmentNotes } from '../../shared/attachment_note.ts';
import { CORPUS, type Store } from '../store/index.ts';
import type { DocumentRow } from '../store/documents.ts';
import type { Retrieval } from '../retrieval/retrieval.ts';
import type { ToolArgs, ToolContext, ToolDef } from './types.ts';

/**
 * read_document -- lets the model read text the user attached to the chat.
 *
 * Same shape as expand_context: a document is an opaque blob (extracted text
 * of whatever the user dropped in), scoped to the chat that owns it, read
 * either by a narrowing query or by paging through raw offsets. `query`
 * ranks the document's pre-split passages: FTS5 bm25() by default, or
 * small-to-big dense / hybrid retrieval when retrieval.mode asks for it
 * (retrieval.js). The tool's interface is the same in every mode.
 */

export const READ_DOCUMENT = 'read_document';

export function currentDocument(store: Store, chatId: string): string | undefined {
  const { ids } = splitAttachmentNotes(store.messages.latestUserContent(chatId));
  return ids.length === 1 ? ids[0] : undefined;
}

export function documentToolDef(single = false): ToolDef {
  return {
    type: 'function',
    function: {
      name: READ_DOCUMENT,
      description: [
        single ? 'Read the current attachment by omitting document_id. For any other document use its exact ID.' : 'Read an attached document by its exact ID.',
        'Documents appear as',
        '"[Attached document: ... (id: <id>, ...)]" notes in the conversation.',
        '',
        'Give a query to search the document for relevant passages (best for',
        'long documents and specific questions), or use offset/limit to page through the',
        'raw text from the start. With neither, returns the beginning of the document.'
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          document_id: {
            type: 'string',
            description: 'The id shown in the "[Attached document: ...]" note, e.g. "a1b2c3d4".'
          },
          query: {
            type: 'string',
            description: 'Free-text query. Returns the best-matching passages, ranked by relevance.'
          },
          offset: {
            type: 'integer',
            description: 'Character offset to start reading from. Ignored when query is given.'
          },
          limit: {
            type: 'integer',
            description: 'Maximum characters to return. Capped by the server budget.'
          }
        },
        required: single ? [] : ['document_id']
      }
    }
  };
}

function header(doc: DocumentRow, note: string) {
  return `[document ${doc.id} · ${doc.filename} · ${doc.char_len.toLocaleString('en-US')} chars · ${note}]`;
}

async function queryView(store: Store, retrieval: Retrieval | null, doc: DocumentRow, query: string, budget: number) {
  const hits = retrieval ? await retrieval.search(CORPUS.DOCUMENTS, { docId: doc.id }, query, 5) : store.documents.searchPassages(doc.id, query, 5);
  if (!hits.length) {
    return `${header(doc, `no match for "${query}"`)}\nTry a broader query, or read from the start with offset/limit.`;
  }
  const out = [header(doc, `${hits.length} passage(s) matching "${query}"`)];
  let used = out[0].length;
  for (const hit of hits) {
    const block = `--- passage ${hit.passageIdx} (offset ${hit.charStart.toLocaleString('en-US')}) ---\n${hit.body}`;
    if (used + block.length > budget) {
      out.push('… remaining matches omitted; narrow the query.');
      break;
    }
    out.push(block);
    used += block.length + 2;
  }
  return out.join('\n\n');
}

function windowView(doc: DocumentRow, offset: number, limit: number, budget: number) {
  const text = doc.content;
  const start = Math.max(0, Math.min(offset, text.length));
  const size = Math.min(limit > 0 ? limit : budget, budget);
  const slice = text.slice(start, start + size);
  const end = start + slice.length;
  const note = `chars ${start.toLocaleString('en-US')}–${end.toLocaleString('en-US')}`;
  const more = end < text.length
    ? `\n[… ${(text.length - end).toLocaleString('en-US')} chars remain; continue with offset=${end}.]`
    : '';
  return `${header(doc, note)}\n${slice}${more}`;
}

/** Runs one read. Returns a string, like every other tool result. */
export async function callReadDocument(args: ToolArgs, { store, retrieval = null, chatId, budget = 8000 }:
  Pick<ToolContext, 'store' | 'chatId'> & { retrieval?: Retrieval | null; budget?: number }): Promise<string> {
  const id = args.document_id === undefined ? currentDocument(store,chatId)
    : typeof args.document_id === 'string' ? args.document_id.trim() : '';
  if (!id) return 'Error: document_id is required unless the current message has exactly one attached document.';
  const chat = store.chats.byId(chatId);
  const doc = chat && store.documents.get(id, chat.user_id);
  if (!doc || doc.chat_id !== chatId) return 'Error: document unavailable in this chat. Use the ID in the attachment note.';

  if (args.query) return queryView(store, retrieval, doc, String(args.query), budget);
  return windowView(doc, Number(args.offset) || 0, Number(args.limit) || 0, budget);
}
