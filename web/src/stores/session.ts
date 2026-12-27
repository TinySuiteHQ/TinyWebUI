/**
 * What the signed-in person may use, from /api/auth/me. The server enforces
 * every feature on its own routes; this only keeps the UI from offering what
 * would be refused. Hidden, not greyed out: a chat-only user should see a chat
 * app, not a settings app with the settings locked.
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api } from '../core/api.ts';
import { FEATURE, type Feature } from '../../../shared/features.ts';
import { hasAccounts, ownSessions } from '../../../shared/settings.ts';
import type { MeReply } from '../../../shared/api.ts';

/** The server's reply (shared/api.ts); until it comes, only what the page needs to draw nothing. */
export type Me = Partial<MeReply> & Pick<MeReply, 'features' | 'models'>;

const thinkingKey = (model: string | null | undefined) => `tinywebui.thinking.${model}`;

export const useSession = defineStore('session', () => {
  const me = ref<Me>({ features: [], models: '*' });
  // localStorage is not reactive; this bumps when a pick is saved so thinkingPick follows.
  const picked = ref(0);

  const features = computed(() => new Set(me.value.features || []));
  const can = (feature: Feature) => features.value.has(feature);
  /** Tier 3: each person picks their own model; otherwise the deployment's one is everyone's. */
  const personal = computed(() => hasAccounts(me.value.authMode));
  /** False only when an admin switched images off for the current model. */
  const modelAcceptsImages = computed(() => me.value.modelImages !== false);
  /** What the account row says: the chosen username, or the email's local part, never the whole address. */
  const displayName = computed(() => me.value.user?.name || me.value.user?.email?.split('@')[0] || '');
  // Settings also opens for someone whose admin lets them customise their own
  // experience, and for anyone with a password of their own to change.
  const settingsVisible = computed(() => can(FEATURE.SETTINGS) || Boolean(me.value.customize?.length) || Boolean(me.value.hasPassword));
  const canLogout = computed(() => Boolean(me.value.logoutUrl) || ownSessions(me.value.authMode));

  /**
   * The thinking level to ask for: what this person last picked for the
   * current model, when the model still offers it, else the model's default.
   * Null when the model leaves thinking to the provider. Kept per browser and
   * per model; the server checks it against the model's settings either way.
   */
  const thinkingPick = computed<string | null>(() => {
    void picked.value;
    const t = me.value.thinking;
    if (!t) return null;
    let saved = null;
    try { saved = localStorage.getItem(thinkingKey(me.value.model)); } catch { /* storage blocked */ }
    // What localStorage holds is any text; only a level the model still offers counts.
    return saved && (t.choices as readonly string[]).includes(saved) ? saved : t.default;
  });

  function setThinkingPick(level: string) {
    try { localStorage.setItem(thinkingKey(me.value.model), level); } catch { /* storage blocked: this send still uses it */ }
    picked.value++;
  }

  // The open chat: the model fields answer for it, since each chat runs on its
  // own model. Null for a new chat, which starts on the person's default.
  let chatScope: string | null = null;

  async function loadAccess(): Promise<Me> {
    const asked = chatScope;
    try {
      const got = await api.get<MeReply>(`/api/auth/me${asked ? `?chat=${encodeURIComponent(asked)}` : ''}`);
      // A reply for a chat already left behind would show its model under this one.
      if (asked === chatScope) me.value = got;
    } catch { /* offline: show nothing extra */ }
    return me.value;
  }

  /** The chat now open (null: none yet); reloads the model fields for it. */
  function setChat(id: string | null): Promise<Me> | undefined {
    if (id === chatScope) return undefined;
    chatScope = id;
    return loadAccess();
  }

  async function logout() {
    let next: string | null | undefined;
    try { next = (await api.post<{ redirect?: string | null }>('/api/auth/logout'))?.redirect; } catch { /* going anyway */ }
    // Behind a gateway, or with a sign-in provider, ending its session too is its job.
    next ||= me.value.logoutUrl;
    if (next) location.href = next;
    else location.reload();
  }

  return { me, can, personal, modelAcceptsImages, displayName, settingsVisible, canLogout, thinkingPick, setThinkingPick, loadAccess, setChat, logout };
});
