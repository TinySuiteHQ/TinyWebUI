import { CORPUS } from '../store/index.ts';
import { splitAttachmentNotes } from '../../shared/attachment_note.ts';
import type { Retrieval } from '../retrieval/retrieval.ts';
import type { ToolArgs, ToolContext, ToolDef } from './types.ts';

/**
 * search_chats -- lets the model look up the user's earlier conversations:
 * what they asked and the answer they finally got. Ranked by the same
 * retrieval engine as read_document (retrieval.js, 'chats' corpus), so it is
 * lexical, dense or hybrid with retrieval.mode. Only the asking chat's owner's
 * chats are searched, and never the asking chat itself -- that one is already
 * in context (and expand_context reads what compaction folded away). A chat
 * in a folder searches only the other chats in that folder: the person put
 * them together to keep that work apart from the rest. `searchAs` is what the
 * turn may find (assistant/chat_access.ts); without any, nothing is searched.
 */

export const SEARCH_CHATS = 'search_chats';

const MAX_RESULTS = 10;

export function chatSearchToolDef(): ToolDef {
  return {
    type: 'function',
    function: {
      name: SEARCH_CHATS,
      description: [
        "Search the user's earlier conversations (not this one) for what they asked and the answers they got.",
        'When this chat is in a folder, only the chats in the same folder are searched.',
        'Use it when the user refers to something discussed before ("like last time", "what did we decide about..."),',
        'or when an earlier answer would save redoing work. Returns the best-matching question/answer pairs,',
        'each with the chat it came from. Phrase the query as the topic, not as a question to the user.'
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to look for, in plain words.' },
          limit: { type: 'integer', description: `How many turns to return, 1-${MAX_RESULTS} (default 5).` }
        },
        required: ['query']
      }
    }
  };
}

const day = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString().slice(0, 10) : 'undated');

function clip(text: unknown, max: number) {
  const t = String(text || '').trim();
  return t.length > max ? `${t.slice(0, max)}… [${(t.length - max).toLocaleString('en-US')} more chars]` : t;
}

/** Runs one search. Returns a string, like every other tool result. */
export async function callSearchChats(args: ToolArgs, { store, retrieval, chatId, searchAs, budget = 8000 }:
  Pick<ToolContext, 'store' | 'chatId' | 'searchAs'> & { retrieval: Retrieval; budget?: number }): Promise<string> {
  const query = typeof args?.query === 'string' ? args.query.trim() : '';
  if (!query) return 'Error: query is required.';
  if (!searchAs?.length) return 'Error: this conversation is not allowed to search the user\'s other chats.';
  const limit = Math.min(MAX_RESULTS, Math.max(1, Number.parseInt(args?.limit, 10) || 5));
  const asking = chatId ? store.chats.byId(chatId) : null;
  if (!asking) return 'Error: chat search requires a current chat.';
  const folder = asking.folder || null;
  const hits = await retrieval.search(CORPUS.CHATS, { userId: asking.user_id, searchAs, excludeChatId: chatId, folder }, query, limit);
  const where = folder ? ` in folder "${folder}"` : '';
  if (!hits.length) return `[search_chats · no earlier conversation${where} matches "${query}"]\nTry a different single keyword from the question or answer. Attachment contents and tool results are not searched.`;

  const out = [`[search_chats · ${hits.length} turn(s)${where} matching "${query}"]`];
  const share = Math.max(400, Math.floor((budget - out[0].length) / hits.length) - 120);
  for (const h of hits) {
    // The attachment instructions and IDs are valid only in the original chat.
    const { text, names } = splitAttachmentNotes(h.question);
    const question = names.length ? text + '\n[Documents in that chat only: ' + JSON.stringify(names) + ']' : text;
    const q = clip(question, Math.min(600, Math.floor(share / 3)));
    const a = h.answer ? clip(h.answer, share - q.length) : '(no answer recorded)';
    out.push(`--- "${h.chatTitle}" · ${day(h.createdAt)} · chat ${h.chatId} ---\nQ: ${q}\nA: ${a}`);
  }
  return out.join('\n\n');
}
