/**
 * manage_assistant: the model makes and changes the person's own assistants
 * ("make me a cooking assistant that only searches the web"). Everything but
 * `list` waits for the person's approval (registered gated in server.ts), and
 * it reaches only the person's own: a shared assistant is the workspace's,
 * changed on its page by someone who may.
 */
import { APPROVAL_PRESETS, AVATAR_COLORS, MEMORY_MODES, type AssistantDef } from '../../shared/assistant.ts';
import { checkDefinition, accessProblems } from './definition.ts';
import { updateAssistant, type AssistantDefaults } from './assistant.ts';
import type { Store } from '../store/index.ts';
import type { PolicyConfig } from '../access/policy.ts';
import type { UserRole } from '../store/users.ts';
import type { findEntry } from '../config/models.ts';
import type { ToolArgs, ToolContext, ToolDef } from '../tools/types.ts';

export const MANAGE_ASSISTANT = 'manage_assistant';

export function assistantToolDef(): ToolDef {
  return {
    type: 'function',
    function: {
      name: MANAGE_ASSISTANT,
      description: [
        'List, create, update or delete the user\'s own assistants: personas they talk to in a messenger thread of their own,',
        'each with its own prompt, tools, approval rule, memory and avatar. Use it when the user asks for a new assistant or',
        'to change one. Everything but list waits for the user to approve it. Shared assistants (and the built-in Tiny) can',
        'only be listed here. Leave out what the user did not ask for: it then follows the workspace\'s defaults.'
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'create', 'update', 'delete'] },
          id: { type: 'string', description: 'update, delete: the assistant\'s id, from list.' },
          definition: {
            type: 'object',
            description: 'create: the whole assistant (name required); update: only the fields to change (null resets one to the default).',
            properties: {
              name: { type: 'string', description: 'Up to 40 characters.' },
              description: { type: 'string', description: 'One line shown under its name.' },
              prompt: { type: 'string', description: 'Who it is and how it behaves, in the second person ("You are ...").' },
              avatar: {
                type: 'object',
                properties: {
                  kind: { type: 'string', enum: ['emoji', 'tiny'] },
                  emoji: { type: 'string' },
                  color: { type: 'string', enum: [...AVATAR_COLORS] }
                }
              },
              tools: { type: ['array', 'null'], items: { type: 'string' }, description: 'Server names or full tool names it may use; null for everything the user may use.' },
              approval: { type: 'string', enum: APPROVAL_PRESETS.filter((p) => p !== 'never') },
              memory: { type: 'string', enum: [...MEMORY_MODES], description: 'own: it remembers apart from the user\'s other assistants.' },
              checkIn: {
                type: ['object', 'null'],
                properties: { time: { type: 'string', description: 'HH:MM, 24-hour' }, prompt: { type: 'string', description: 'What to look for each day.' } }
              }
            }
          }
        },
        required: ['action']
      }
    }
  };
}

export interface AssistantToolDeps {
  store: Store;
  cfg: () => PolicyConfig & Parameters<typeof findEntry>[0] & AssistantDefaults;
  roleOf: (userId: string | null) => UserRole | null;
  /** Whether a reply is being written in a chat: an assistant is not deleted under one. */
  isRunning: (chatId: string) => boolean;
  /** Whether this person may have automations, which a check-in is. */
  automations: (userId: string | null) => boolean;
  /** A check-in was made, moved or removed: the scheduler looks again. */
  rearm: () => void;
}

const line = (a: { id: string; shared: boolean; builtin: string | null; def: AssistantDef }) =>
  `- ${a.def.name} (id ${a.id}${a.builtin ? ', built in' : a.shared ? ', shared' : ', yours'})${a.def.description ? `: ${a.def.description}` : ''}`
  + `; tools: ${a.def.tools ? a.def.tools.join(', ') || 'none' : 'all'}; memory: ${a.def.memory ?? 'shared'}`;

export function callManageAssistant(args: ToolArgs, { store, cfg, roleOf, isRunning, automations, rearm, userId = null }: AssistantToolDeps & Pick<ToolContext, 'userId'>): string {
  const owner = userId ?? null;
  const action = String(args?.action ?? '');
  if (action === 'list') {
    const all = store.assistants.visible(owner);
    return all.length ? all.map(line).join('\n') : 'No assistants yet.';
  }
  const check = (raw: unknown, partial: boolean) => {
    const { def, problems } = checkDefinition(raw, { partial });
    problems.push(...accessProblems(def, { cfg: cfg(), role: roleOf(owner), canShare: false, shared: false }));
    return { def, problems };
  };
  if (action === 'create') {
    const { def, problems } = check(args?.definition, false);
    if (problems.length) return `Error: ${problems.join('; ')}`;
    const made = store.assistants.create(def as AssistantDef, { shared: false }, owner);
    return `Created ${made.def.name} (id ${made.id}). It is in the user's Assistants list, ready to talk to.`;
  }
  if (action !== 'update' && action !== 'delete') return 'Error: action must be list, create, update or delete.';
  const id = String(args?.id ?? '');
  const found = store.assistants.get(id, owner);
  if (!found) return `Error: no assistant with id "${id}"; list them first.`;
  if (found.shared || found.builtin) return `Error: ${found.def.name} is shared with the workspace; only its page in the app can change it.`;
  if (action === 'delete') {
    const thread = store.chats.findThread(found.id, owner);
    if (thread && isRunning(thread.id)) return `Error: ${found.def.name} is writing a reply right now; try again once it is done.`;
    store.assistants.delete(found.id);
    rearm();
    return `Deleted ${found.def.name}. Its conversation stays, as an ordinary chat.`;
  }
  const { def, problems } = check(args?.definition, true);
  if (problems.length) return `Error: ${problems.join('; ')}`;
  const { saved, checkInChanged } = updateAssistant(store, found, def, owner, { automations: automations(owner), cfg: cfg() });
  if (checkInChanged) rearm();
  return `Updated ${saved.def.name}.`;
}
