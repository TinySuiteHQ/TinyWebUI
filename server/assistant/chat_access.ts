/**
 * Which of a person's conversations a turn may read, beside its own. An
 * assistant decides what it can look for (chatSearch in its definition; for
 * ordinary chats, the workspace's chatSearchAssistants), and each conversation
 * decides whether it can be found (chats.search_as): a read needs both.
 * turnSetup() resolves this once per turn, and every tool that can show
 * another chat's content (search_chats, manage_automation) reads its answer.
 */
import { SEARCH_AS, type ChatSearch, type SearchAs } from '../../shared/assistant.ts';
import type { ChatRow } from '../store/chats.ts';

/** The kinds of conversation a turn may read; empty: none but its own. `assistant` is null in an ordinary chat. */
export function searchAccess(assistant: { chatSearch: ChatSearch } | null, cfg: { chatSearchAssistants?: boolean }): SearchAs[] {
  const { chats, assistants } = assistant?.chatSearch ?? { chats: true, assistants: cfg.chatSearchAssistants === true };
  return [...(chats ? [SEARCH_AS.CHAT] : []), ...(assistants ? [SEARCH_AS.ASSISTANT] : [])];
}

/** Whether a turn in `ownChatId` with this access may read `chat`. Its own is always open to it. */
export function mayRead(access: readonly SearchAs[] | undefined, chat: Pick<ChatRow, 'id' | 'search_as'> | null, ownChatId: string): boolean {
  if (!chat) return false;
  return chat.id === ownChatId || (chat.search_as !== SEARCH_AS.NONE && Boolean(access?.includes(chat.search_as)));
}
