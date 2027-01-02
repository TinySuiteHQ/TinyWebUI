/** A small, chat-scoped checklist that the model can maintain during a task. */
import { resolveRef, shortRef } from './references.ts';
import type { Task } from '../store/chats.ts';
import type { ToolArgs, ToolContext, ToolDef } from './types.ts';

export const MANAGE_TASKS = 'manage_tasks';

const view = (task: Task) => ({ ref: shortRef('task', task.id), ...task });

export function taskToolDef(): ToolDef {
  return {
    type: 'function',
    function: {
      name: MANAGE_TASKS,
      description: 'Keep a visible checklist for this chat. Create tasks when a request has multiple steps. Mark a task in_progress when you start it and completed as soon as it is done; before your final answer, make sure no finished task is still open. Update several tasks at once with ids. This is a checklist, not a scheduled automation.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'update', 'list'] },
          title: { type: 'string', description: 'Short task title for add.' },
          id: { type: 'string', description: 'Task ref or full ID returned by add or list, for update.' },
          ids: { type: 'array', items: { type: 'string' }, description: 'Several distinct task refs or IDs to set to the same status, for update.' },
          status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: 'New status for update.' }
        },
        required: ['action']
      }
    }
  };
}

export function callManageTasks(args: ToolArgs, { store, chatId, onChange }:
  Partial<Pick<ToolContext, 'store' | 'chatId'>> & { onChange?: (tasks: Task[]) => void } = {}): string {
  if (!store || !chatId) return 'Error: this tool requires a chat.';
  const { action } = args || {};
  if (action === 'list') return JSON.stringify({ tasks: store.chats.listTasks(chatId).map(view) });
  if (action === 'add') {
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    if (!title || title.length > 200) return 'Error: title must be 1–200 characters.';
    if (store.chats.listTasks(chatId).length >= 50) return 'Error: this chat has reached the 50-task limit.';
    const task = store.chats.addTask(chatId, title);
    onChange?.(store.chats.listTasks(chatId));
    return task ? JSON.stringify({ task: view(task) }) : 'Error: could not add task.';
  }
  if (action === 'update') {
    const batch = args.ids !== undefined;
    const refs: unknown = batch ? args.ids : [args.id];
    if ((batch && args.id !== undefined) || !Array.isArray(refs) || !refs.length || refs.length > 50
      || !['pending', 'in_progress', 'completed'].includes(args.status)) {
      return 'Error: update requires either id or ids and a valid status.';
    }
    const available = store.chats.listTasks(chatId);
    const ids = new Set<string>();
    for (const ref of refs) {
      const task = resolveRef('task', available, ref);
      if (!task || ids.has(task.id)) return 'Error: task not found in this chat, ambiguous or repeated. Nothing changed. List tasks and retry with distinct IDs.';
      ids.add(task.id);
    }
    const tasks = store.chats.updateTasks(chatId, [...ids], args.status);
    if (!tasks?.[0]) return 'Error: tasks changed. Nothing updated. List tasks again.';
    onChange?.(store.chats.listTasks(chatId));
    return JSON.stringify(batch ? { tasks: tasks.map(view) } : { task: view(tasks[0]) });
  }
  return 'Error: action must be add, update, or list.';
}

/**
 * The open checklist, for the budget footer. The model otherwise sees tasks
 * only in the tool results that created them, which scroll out of attention
 * within a turn and are gone from view entirely on the next one.
 */
export function openTasksNote(tasks: Task[] | null | undefined): string {
  const open = (tasks || []).filter((t) => t.status !== 'completed');
  if (!open.length) return '';
  const lines = open.map((t) => `- ${shortRef('task', t.id)} [${t.status}] ${t.title}`);
  return `\n[Open tasks -- update them with ${MANAGE_TASKS} as you finish each one:\n${lines.join('\n')}]`;
}
