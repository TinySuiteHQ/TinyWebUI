/**
 * manage_assistant: the model makes and changes the person's own assistants
 * ("make me a cooking assistant that only searches the web"). Everything but
 * `list` waits for the person's approval (registered gated in server.ts), and
 * it reaches only the person's own: a shared assistant is the workspace's,
 * changed on its page by someone who may.
 */
import { CONFIG_OWNED } from '../store/assistants.ts';
import { APPROVAL_PRESETS, AVATAR_COLORS, DEFAULT_CHAT_SEARCH, MEMORY_MODES, type AssistantDef } from '../../shared/assistant.ts';
import { ASSISTANT_MODEL_SCHEMA } from '../../shared/settings.ts';
import { checkDefinition, accessProblems } from './definition.ts';
import { updateAssistant, type AssistantDefaults } from './assistant.ts';
import type { Store } from '../store/index.ts';
import { FEATURE } from '../../shared/features.ts';
import { imageChoices, type ImageGenerationConfig } from '../../shared/image_models.ts';
import { resolveRef, shortRef } from '../tools/references.ts';
import { featuresFor, modelsFor, type PolicyConfig } from '../access/policy.ts';
import type { UserRole } from '../store/users.ts';
import { enabledEntries, type findEntry } from '../config/models.ts';
import type { ToolArgs, ToolContext, ToolDef } from '../tools/types.ts';

export const MANAGE_ASSISTANT = 'manage_assistant';

/**
 * A call that says what an assistant may read or who may read it: its memory,
 * its search, whether its conversation can be found, and its tools (the search
 * and the memory server are among them). It asks every time, narrowing or not,
 * so no assistant widens its own access on an old "always allow".
 */
const ACCESS_FIELDS = ['imageModel', 'memory', 'chatSearch', 'searchable', 'tools'] as const;
export function changesAccess(args: ToolArgs): boolean {
  const def = args?.definition;
  // Deleting memories cannot be undone, so that asks every time too.
  if (args?.action === 'delete') return args.memories === 'delete';
  return (args?.action === 'create' || args?.action === 'update') && Boolean(def) && typeof def === 'object'
    && ACCESS_FIELDS.some((k) => (def as Record<string, unknown>)[k] !== undefined);
}

export function assistantToolDef(): ToolDef {
  return {
    type: 'function',
    function: {
      name: MANAGE_ASSISTANT,
      description: [
        'List, create, update or delete the user\'s own assistants: personas they talk to in a messenger thread of their own,',
        'each with its own prompt, tools, approval rule, memory and avatar. Use it when the user asks for a new assistant or',
        'to change one. List first for permitted chat and image model IDs and assistant refs. Everything but list waits for the user to approve it. Shared assistants (and the built-in Tiny) can',
        'only be listed here. Leave out what the user did not ask for: it then follows the workspace\'s defaults.'
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'create', 'update', 'delete'] },
          id: { type: 'string', description: 'update, delete: the ref or full id from list.' },
          memories: { type: 'string', enum: ['keep', 'delete'], description: 'delete: what happens to what it remembered on its own. Ask the user which.' },
          definition: {
            type: 'object',
            description: 'create: the whole assistant (name required); update: only the fields to change (null resets a field except imageModel, tools and checkIn, which use "inherit").',
            properties: {
              name: { type: 'string', description: 'Up to 40 characters.' },
              description: { type: 'string', description: 'One line shown under its name.' },
              prompt: { type: 'string', description: 'Who it is and how it behaves, in the second person ("You are ...").' },
              avatar: {
                type: 'object',
                properties: {
                  kind: { type: 'string', enum: ['emoji', 'tiny'] },
                  emoji: { type: 'string' },
                  color: { type: 'string', description: `One of ${AVATAR_COLORS.join(', ')}, or a hex colour like #3fa79c.` }
                }
              },
              model: { type: ['string', 'null'], description: 'A permitted catalog id, or null to inherit.' },
              imageModel: { type: ['string','null'], description: 'Image catalog ID, null to disable, or "inherit" on update.' },
              modelSettings: { ...ASSISTANT_MODEL_SCHEMA, type: ['object', 'null'], description: 'Replaces the model overrides as a group. Keep unchanged values from list. Null resets all.' },
              tools: {
                anyOf: [{ type: ['array', 'null'], items: { type: 'string' } }, { const: 'inherit' }],
                description: 'Server or full tool names. Use [] for basics only, null for all permitted tools, or "inherit" on update to restore workspace defaults.'
              },
              approval: { type: ['string', 'null'], enum: [...APPROVAL_PRESETS.filter((p) => p !== 'never'), null] },
              memory: { type: ['string', 'null'], enum: [...MEMORY_MODES, null], description: 'own: it remembers apart from the user\'s other assistants. none: it has no long-term memory.' },
              chatSearch: {
                type: 'object', description: 'What it may look up with search_chats.',
                properties: {
                  chats: { type: 'boolean', description: 'The user\'s ordinary chats. Default true.' },
                  assistants: { type: 'boolean', description: 'Conversations with other assistants that are searchable. Default false.' }
                }
              },
              searchable: { type: 'boolean', description: 'true: chats and assistants that may search assistants can find its conversation. Default false.' },
              replyPass: { type: ['boolean', 'null'], description: 'Shorten long answers for the messenger thread.' },
              noEmDashes: { type: ['boolean', 'null'], description: 'Replace em dashes in replies.' },
              screenshots: { type: ['boolean', 'null'], description: 'Show screenshots while browsing.' },
              checkIn: {
                description: 'Use null to disable or "inherit" on update to restore the workspace check-in.',
                anyOf: [{ const: 'inherit' }, {
                  type: ['object', 'null'],
                  properties: { time: { type: 'string', description: 'HH:MM, 24-hour' }, prompt: { type: 'string', description: 'What to look for each day.' } }
                }]
              }
            } satisfies Record<keyof AssistantDef, object>
          }
        },
        required: ['action']
      }
    }
  };
}

export interface AssistantToolDeps {
  store: Store;
  cfg: () => PolicyConfig & Parameters<typeof findEntry>[0] & AssistantDefaults & { imageGeneration?: ImageGenerationConfig };
  roleOf: (userId: string | null) => UserRole | null;
  /** Whether a reply is being written in a chat: an assistant is not deleted under one. */
  isRunning: (chatId: string) => boolean;
  /** What an assistant remembered on its own (assistant/memory.ts). */
  ownMemory: (userId: string | null, id: string) => Promise<{ count: number | null }[]>;
  forgetMemory: (userId: string | null, id: string) => Promise<void>;
  /** Whether this person may have automations, which a check-in is. */
  automations: (userId: string | null) => boolean;
  /** A check-in was made, moved or removed: the scheduler looks again. */
  rearm: () => void;
}

const searches = (def: AssistantDef) => {
  const s = { ...DEFAULT_CHAT_SEARCH, ...def.chatSearch };
  return [s.chats && 'ordinary chats', s.assistants && 'other assistants'].filter(Boolean).join(' and ') || 'nothing';
};
function choices(cfg: ReturnType<AssistantToolDeps['cfg']>, role: UserRole | null) {
  const features = featuresFor(cfg, role);
  const allowed = modelsFor(cfg, role);
  const models = features.has(FEATURE.MODEL_PICKER) ? enabledEntries(cfg)
    .filter(m => allowed === '*' || allowed.includes(m.id))
    .map(m => ({ id: m.id, label: m.label || m.id })) : [];
  const images = features.has(FEATURE.IMAGE_CREATE) || features.has(FEATURE.IMAGE_EDIT)
    ? imageChoices(cfg.imageGeneration ?? {}) : [];
  return { models, images };
}

const line = (a: { id: string; shared: boolean; builtin: string | null; def: AssistantDef }, defaults: AssistantDefaults['assistantDefaults'], catalog: ReturnType<typeof choices>) =>
  `- ${a.def.name} (id ${a.id}${a.builtin === CONFIG_OWNED ? ', set in the config file' : a.builtin ? ', built in' : a.shared ? ', shared' : ', yours'})${a.def.description ? `: ${a.def.description}` : ''}`
  + (catalog.models.some(m => m.id === a.def.model) ? `; model: ${a.def.model}` : '')
  + (a.def.imageModel === null || catalog.images.some(m => m.id === a.def.imageModel) ? ' image model: ' + (a.def.imageModel ?? 'off') : '')
  + (a.def.modelSettings ? `; modelSettings: ${JSON.stringify(a.def.modelSettings)}` : '')
  + `; tools: ${((a.def.tools === undefined ? defaults?.tools : a.def.tools)?.join(', ') ?? 'all') || 'basics only'}; memory: ${a.def.memory ?? defaults?.memory ?? 'shared'}`
  + `; ref: ${shortRef('assistant', a.id)}; searches: ${searches(a.def)}; searchable by others: ${a.def.searchable ? 'yes' : 'no'}`;

export async function callManageAssistant(args: ToolArgs, { store, cfg, roleOf, isRunning, ownMemory, forgetMemory, automations, rearm, userId = null }: AssistantToolDeps & Pick<ToolContext, 'userId'>): Promise<string> {
  const owner = userId ?? null;
  const action = args?.action;
  const config = cfg();
  const role = roleOf(owner);
  const catalog = choices(config, role);
  if (action === 'list') {
    const all = store.assistants.visible(owner);
    const rows = all.map(a => line(a, config.assistantDefaults, catalog));
    return ['Permitted models (use id): ' + JSON.stringify(catalog), ...rows].join('\n');
  }
  const check = (raw: unknown, partial: boolean) => {
    const { def, problems } = checkDefinition(raw, { partial });
    if (def.model && !catalog.models.some(m => m.id === def.model)) problems.push('Use a permitted model ID from list.');
    if (def.imageModel && !catalog.images.some(m => m.id === def.imageModel)) problems.push('Use a permitted imageModel ID from list.');
    problems.push(...accessProblems(def, { cfg: config, role, canShare: false, shared: false }));
    return { def, problems };
  };
  if (action === 'create') {
    const { def, problems } = check(args?.definition, false);
    if (problems.length) return `Error: ${problems.join('; ')}`;
    const made = store.assistants.create(def as AssistantDef, { shared: false }, owner);
    return `Created ${made.def.name} (id ${made.id}). Ref ${shortRef('assistant', made.id)}. It is in the user's Assistants list, ready to talk to.`;
  }
  if (action !== 'update' && action !== 'delete') return 'Error: action must be list, create, update or delete.';
  const id = args?.id;
  const found = resolveRef('assistant', store.assistants.visible(owner), id);
  if (!found) return `Error: no assistant with id "${id}"; list them first.`;
  if (found.builtin === CONFIG_OWNED) return `Error: ${found.def.name} is set in the config file, so it can only be changed there.`;
  if (found.shared || found.builtin) return `Error: ${found.def.name} is shared with the workspace; only its page in the app can change it.`;
  if (action === 'delete') {
    const thread = store.chats.findThread(found.id, owner);
    if (thread && isRunning(thread.id)) return `Error: ${found.def.name} is writing a reply right now; try again once it is done.`;
    const memories = args?.memories;
    if (memories === 'delete') {
      try { await forgetMemory(owner, found.id); }
      catch (err) { return `Error: its memories could not all be deleted (${(err as Error).message}), so ${found.def.name} was kept.`; }
    } else if (memories !== 'keep') {
      const count = (await ownMemory(owner, found.id)).reduce<number | null>((sum, s) => (sum === null || s.count === null ? null : sum + s.count), 0);
      if (count !== 0) return `Error: ${found.def.name} ${count === null ? 'may have memories' : `has ${count} ${count === 1 ? 'memory' : 'memories'}`} of its own. Ask the user whether to keep or delete them, then say so in "memories".`;
    }
    store.assistants.delete(found.id);
    rearm();
    return `Deleted ${found.def.name}${memories === 'delete' ? ' and its memories' : ''}. Its conversation stays, as an ordinary chat.`;
  }
  const { def, problems } = check(args?.definition, true);
  if (problems.length) return `Error: ${problems.join('; ')}`;
  const { saved, checkInChanged } = updateAssistant(store, found, def, owner, { automations: automations(owner), cfg: cfg() });
  if (checkInChanged) rearm();
  return `Updated ${saved.def.name}.`;
}
