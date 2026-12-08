import { json, readJson } from '../http.ts';
import { FEATURE } from '../../shared/features.ts';
import { ASSISTANT_NAME, isReaction } from '../../shared/assistant.ts';
import { ensureAssistant } from '../assistant/assistant.ts';
import type { Route, RouteDeps } from './types.ts';
import type { AssistantReply } from '../../shared/api.ts';

/**
 * The assistant chat (assistant/assistant.ts) and reactions. The chat itself
 * is read, streamed and written through the ordinary chat routes; these only
 * find it (making it on first use) and let the person react.
 */
export function assistantRoutes({ store, runs, scheduler, config }: Pick<RouteDeps, 'store' | 'runs' | 'scheduler' | 'config'>): Route[] {
  // Read per request: a Save in settings counts at once.
  const enabled = () => config().assistantEnabled !== false;
  const fixedModel = () => (config().assistantModel ? { model: config().assistantModel } : {});
  return [
    // The person's assistant chat, if they have one yet. Only looks: the
    // sidebar asks often, and a chat (with a daily check-in that costs tokens)
    // must not appear for someone who never opened it.
    { method: 'GET', path: /^\/api\/assistant$/, feature: FEATURE.CHAT, handle: ({ res, auth }) => {
      if (!enabled()) return json(res, 200, { enabled: false, chatId: null } satisfies AssistantReply);
      const chat = store.chats.findAssistant(auth.userId);
      if (!chat) return json(res, 200, { enabled: true, chatId: null, ...fixedModel() } satisfies AssistantReply);
      return json(res, 200, { enabled: true, ...fixedModel(), chatId: chat.id, title: chat.title, unread: chat.unread_at != null, running: runs.isRunning(chat.id) } satisfies AssistantReply);
    } },

    // Opened for the first time: made, with its daily check-in scheduled in
    // the timezone the browser reports. Opening it again changes nothing.
    { method: 'POST', path: /^\/api\/assistant$/, feature: FEATURE.CHAT, handle: async ({ req, res, auth }) => {
      if (!enabled()) return json(res, 403, { error: `${ASSISTANT_NAME} is turned off in settings` });
      const { timezone } = await readJson(req);
      const chat = ensureAssistant(store, auth.userId, {
        timezone: typeof timezone === 'string' ? timezone : undefined,
        automations: auth.features.has(FEATURE.AUTOMATIONS),
        checkIn: config().assistantCheckIn
      });
      scheduler.arm();
      return json(res, 200, { enabled: true, ...fixedModel(), chatId: chat.id, title: chat.title, unread: chat.unread_at != null, running: runs.isRunning(chat.id) } satisfies AssistantReply);
    } },

    // The person's reaction to the answer a message got (null clears it).
    { method: 'POST', path: /^\/api\/chats\/([\w.-]+)\/reactions$/, feature: FEATURE.CHAT, handle: async ({ req, res, auth, params: [chatId] }) => {
      const { seq, emoji } = await readJson(req);
      if (!store.chats.get(chatId, auth.userId)) return json(res, 404, { error: 'no such chat' });
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) return json(res, 400, { error: 'seq must be a message number' });
      if (emoji !== null && !isReaction(emoji)) return json(res, 400, { error: 'not one of the reactions' });
      if (!store.messages.setReaction(chatId, seq, 'user', emoji)) return json(res, 404, { error: 'no such message' });
      return json(res, 200, { ok: true });
    } }
  ];
}
