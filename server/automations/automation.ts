import { CronExpressionParser } from 'cron-parser';
import type { Automation, AutomationPatch } from '../store/automations.ts';
import type { Scope } from '../store/scope.ts';
import type { ToolArgs, ToolContext, ToolDef } from '../tools/types.ts';
import { AUTOMATION_SOURCE } from '../store/automations.ts';
import { resolveRef, shortRef } from '../tools/references.ts';
import { mayRead } from '../assistant/chat_access.ts';

/** Starts a run now, or queues it behind the chat's current one (scheduler.trigger). */
export type TriggerAutomation = (automation: Automation, userId: Scope) => Promise<{ runId: string; status: string; chatId: string }>;

export function validateSchedule(cron: unknown, timezone: unknown, now = Date.now()): { cron: string; timezone: string; nextRunAt: number } {
  const tz = String(timezone || '').trim();
  if (!tz) throw new Error('timezone is required');
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); }
  catch { throw new Error(`invalid IANA timezone: ${tz}`); }
  let nextRunAt;
  try {
    nextRunAt = CronExpressionParser.parse(String(cron || ''), {
      currentDate: new Date(now), tz
    }).next().getTime();
  } catch (err) {
    throw new Error(`invalid cron schedule: ${err.message}`);
  }
  return { cron: String(cron).trim(), timezone: tz, nextRunAt };
}

function cleanFields(input: ToolArgs, { requireAll = false } = {}) {
  const fields: AutomationPatch & { name?: string; prompt?: string } = {};
  for (const key of ['name', 'prompt'] as const) {
    if (input[key] === undefined && !requireAll) continue;
    const val = typeof input[key] === 'string' ? input[key].trim() : '';
    if (!val) throw new Error(`${key} is required`);
    if (val.length > (key === 'prompt' ? 12000 : 120)) throw new Error(`${key} is too long`);
    fields[key] = val;
  }
  for (const key of ['cron', 'timezone'] as const) {
    if (input[key] !== undefined && typeof input[key] !== 'string') throw new Error(key + ' must be text');
  }
  if (requireAll) {
    const cron = input.cron ?? '';
    const timezone = input.timezone ?? '';
    Object.assign(fields, validateSchedule(cron, timezone));
  }
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new Error('enabled must be a boolean');
    fields.enabled = input.enabled;
  }
  return fields;
}

export const MANAGE_AUTOMATION = 'manage_automation';

export function automationToolDef(): ToolDef {
  return {
    type: 'function',
    function: {
      name: MANAGE_AUTOMATION,
      description: [
        'Manage scheduled automations: a prompt that runs on its own, on a cron schedule, in this chat.',
        'Use it when the user wants something done repeatedly or later without them ("every morning',
        'summarise...", "check X each Friday"). For steps of the current request use manage_tasks instead.',
        '',
        'Each run starts fresh: it sees only its own prompt and the previous run\'s result, not this',
        'conversation, and nobody is there to answer questions. Write `prompt` so it stands alone:',
        'what to do, where, and what to report.',
        '',
        'Actions and what each needs:',
        '- list: nothing. Returns every automation with its id, schedule and last result.',
        '- create: name, prompt, cron, timezone. Starts running on schedule immediately.',
        '- update: id, plus only the fields to change. cron and timezone are checked together.',
        '- delete: id. Permanent and requires approval.',
        '- trigger: id. Runs it once now; queued if the chat is busy.',
        '',
        'An automation keeps running until someone stops it, so before create or delete, make sure',
        'the user asked for exactly that (schedule, timezone, what it does). If any of those is unclear,',
        'ask first. Pausing is update with enabled=false.'
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'create', 'update', 'delete', 'trigger'] },
          id: { type: 'string', description: 'Use the ref or full id from list or create. For update, delete and trigger.' },
          name: { type: 'string', description: 'Short label shown to the user, e.g. "Morning inbox summary". Up to 120 characters.' },
          prompt: { type: 'string', description: 'The instruction each run carries out, written to stand alone (see above). Up to 12000 characters.' },
          cron: { type: 'string', description: 'Five fields: minute hour day-of-month month day-of-week. "0 9 * * 1-5" is 09:00 on weekdays; "*/30 * * * *" is every 30 minutes.' },
          timezone: { type: 'string', description: 'IANA timezone, e.g. "Europe/Vienna". Required on create. Omit on update to keep the current timezone.' },
          enabled: { type: 'boolean', description: 'false pauses the automation, true resumes it. New automations default to enabled.' }
        },
        required: ['action']
      }
    }
  };
}

export async function manageAutomation(args: ToolArgs, { store, chatId, searchAs, triggerAutomation, unattended = false }:
  Pick<ToolContext, 'store' | 'chatId' | 'searchAs'> & { triggerAutomation?: TriggerAutomation; unattended?: boolean }): Promise<string> {
  const action = args?.action;
  if (unattended && action === 'delete') return 'Error: deleting an automation requires approval. Pause it instead.';
  // A scheduled run has nobody watching it. Letting it start more runs is how
  // one trigger becomes an endless self-requeueing loop, and how text injected
  // through a tool result turns into a standing schedule. Adjusting
  // an existing automation stays allowed -- "stop once X is done" is legitimate.
  if (unattended && (action === 'create' || action === 'trigger')) {
    return `Error: "${action}" is not available inside a scheduled run. Tell the user in your result if a new automation or run is needed.`;
  }
  const chat = chatId ? store.chats.byId(chatId) : null;
  if (!chat) throw new Error('automation management requires a current chat');
  const userId = chat.user_id;
  // What an automation is told and what it last wrote are content of the chat it
  // posts into. In a conversation this turn may not read (chat_access.ts), only
  // its name and schedule show, and it cannot be told or made to do something.
  const readable = (a: Automation) => mayRead(searchAs, store.chats.byId(a.chatId), chatId);
  const view = (a: Automation) => {
    const ref = shortRef('automation', a.id);
    if (readable(a)) return { ref, ...a };
    const { prompt: _prompt, lastResult: _result, ...rest } = a;
    return { ref, ...rest, private: 'In a conversation this one may not read: its prompt and result are left out.' };
  };
  const PRIVATE = 'Error: this automation belongs to a conversation this one may not read, so it can only be paused, rescheduled, renamed or deleted from here.';
  if (action === 'list') return JSON.stringify(store.automations.list(userId).map(view));
  if (action === 'create') {
    const fields = cleanFields(args, { requireAll: true });
    // requireAll: cleanFields has filled every field create needs, or thrown.
    const row = store.automations.create({ ...fields as Required<Pick<typeof fields, 'name' | 'prompt' | 'cron' | 'timezone' | 'nextRunAt'>>, chatId, source: AUTOMATION_SOURCE.MODEL }, userId);
    return row ? JSON.stringify(view(row)) : 'Error: automation could not be created.';
  }
  if (typeof args.id !== 'string' || !args.id) throw new Error('id is required');
  const current = resolveRef('automation', store.automations.list(userId), args.id);
  if (!current) return 'Error: no such automation or ambiguous reference. List automations and use the full ID.';
  if ((action === 'delete' || action === 'update') && current.fromConfig) {
    return 'Error: this automation is set in the config file, so it can only be changed there. Tell the user.';
  }
  if (action === 'delete') return store.automations.delete(current.id, userId)
    ? `Deleted automation ${current.id}.` : 'Error: no such automation';
  if (action === 'trigger') {
    if (!readable(current)) return PRIVATE;
    if (!triggerAutomation) throw new Error('manual triggering is unavailable');
    return JSON.stringify(await triggerAutomation(current, userId));
  }
  if (action === 'update') {
    if (args.prompt !== undefined && !readable(current)) return PRIVATE;
    const fields = cleanFields(args);
    if (args.cron !== undefined || args.timezone !== undefined || (fields.enabled && !current.enabled)) {
      Object.assign(fields, validateSchedule(args.cron ?? current.cron, args.timezone ?? current.timezone));
    }
    if (!Object.keys(fields).length) return 'Error: update needs at least one field to change.';
    const row = store.automations.update(current.id, fields, userId);
    return row ? JSON.stringify(view(row)) : 'Error: no such automation';
  }
  throw new Error('action must be list, create, update, delete, or trigger');
}

export function nextSchedule(cron: unknown, timezone: unknown, now = Date.now()): number {
  return validateSchedule(cron, timezone, now).nextRunAt;
}

export function runMessage(automation: Pick<Automation, 'name' | 'cron' | 'timezone' | 'prompt' | 'lastResult'>): string {
  const previous = automation.lastResult
    ? `\n\nPrevious run result (truncated):\n${automation.lastResult.slice(0, 2000)}` : '';
  return [
    `[Scheduled automation: ${automation.name}]`,
    `Schedule: ${automation.cron} (${automation.timezone})`,
    // Without this the model reads an ordinary user turn and may stop to ask a
    // clarifying question that nobody will ever answer.
    'This is an unattended run: no one is present to answer questions. Complete the task'
      + ' with sensible assumptions and state them, or report exactly what blocked it.',
    '',
    automation.prompt
  ].join('\n') + previous;
}
