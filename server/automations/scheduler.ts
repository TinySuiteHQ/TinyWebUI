import { ASSISTANT_KIND, isNothingToday } from '../../shared/assistant.ts';
import { nextSchedule, runMessage } from './automation.ts';
import { ORIGIN } from '../../shared/origins.ts';
import { FEATURE } from '../../shared/features.ts';
import type { Store } from '../store/index.ts';
import type { Automation } from '../store/automations.ts';
import type { ChatRow } from '../store/chats.ts';
import type { Scope } from '../store/scope.ts';
import type { UserRole } from '../store/users.ts';
import type { ToolDef } from '../harness/types.ts';

/** The part of the app the scheduler drives runs through (built in server.js). */
export interface SchedulerApp {
  store: Store;
  /** Read at each run, so turning Tiny off pauses its check-ins at once. */
  cfg: { assistantEnabled?: boolean };
  runs: {
    isRunning(chatId: string): boolean;
    start(opts: {
      chat: ChatRow; model: string; role?: UserRole | null; tools: ToolDef[]; historyFromSeq: number; unattended: boolean;
      onFinish: (outcome: { ok: boolean; error?: unknown; result?: unknown }) => void;
    }): unknown;
  };
  modelFor(userId: string | null, role: UserRole | null | undefined, chat?: { model: string | null } | null): string;
  toolsFor(features: Set<string>): ToolDef[];
  ownerFeatures(userId: string | null): Set<string>;
}

export type Scheduler = ReturnType<typeof createScheduler>;

/**
 * Runs automations: on their cron schedule, or on demand. A run needs its
 * chat idle; a manual trigger for a busy chat waits in a per-chat queue and
 * starts once the chat's current run ends (`drain`, which the run manager
 * calls). Scheduled occurrences that find the chat busy are skipped, not
 * queued, and occurrences missed while the process was down are not replayed.
 *
 * `app` supplies the store, runs, and modelFor/toolsFor/ownerFeatures.
 */
export function createScheduler(app: SchedulerApp) {
  const { store, runs } = app;
  const pendingManual = new Map<string, { automationId: string; userId: Scope; runId: string }[]>();
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;

  function launch(automation: Automation, runId: string, trigger = 'schedule') {
    // Nobody is at the keyboard to be turned away, so a disabled or pending
    // owner is checked here: their schedules stop the moment their access does.
    if (automation.userId && (store.users.get(automation.userId)?.status !== 'approved' || !app.ownerFeatures(automation.userId).has(FEATURE.AUTOMATIONS))) {
      store.automations.updateRun(runId, { status: 'skipped', finishedAt: Date.now(), error: 'Owner account is not active.' });
      return true;
    }
    const chat = store.chats.get(automation.chatId, automation.userId);
    if (!chat) {
      store.automations.updateRun(runId, { status: 'failed', finishedAt: Date.now(), error: 'Target chat no longer exists.' });
      return false;
    }
    // Assistants turned off: their check-ins pause (skipped, not failed), and resume when it is back.
    if (chat.kind === ASSISTANT_KIND && app.cfg.assistantEnabled === false) {
      store.automations.updateRun(runId, { status: 'skipped', finishedAt: Date.now(), error: 'Assistants are turned off in settings.' });
      return true;
    }
    if (runs.isRunning(chat.id)) return false;
    // A snapshot, not a reference: the card still reads right after the
    // automation is renamed or deleted.
    const origin = {
      type: ORIGIN.AUTOMATION, automationId: automation.id, runId, trigger,
      name: automation.name, cron: automation.cron, timezone: automation.timezone, prompt: automation.prompt
    };
    const firstSeq = store.messages.add(chat.id, { role: 'user', content: runMessage(automation), origin });
    store.automations.updateRun(runId, { status: 'running', startedAt: Date.now() });
    const role = automation.userId ? store.users.get(automation.userId)?.role : null;
    runs.start({
      chat,
      model: app.modelFor(automation.userId, role, chat),
      role,
      tools: app.toolsFor(app.ownerFeatures(automation.userId)),
      historyFromSeq: firstSeq,
      unattended: true,
      onFinish: ({ ok, error, result }) => {
        // Failed runs too: a result nobody asked to watch is found in the sidebar.
        // Not a check-in that found nothing: it has nothing to show.
        if (ok === false || !isNothingToday(result)) store.chats.markUnread(chat.id);
        store.automations.updateRun(runId, {
          status: ok ? 'completed' : 'failed', finishedAt: Date.now(),
          result: String(result || '').slice(0, 200000), error: error ? String(error).slice(0, 1000) : null
        });
        arm();
      }
    });
    return true;
  }

  async function trigger(automation: Pick<Automation, 'id'>, userId: Scope) {
    const owned = store.automations.get(automation.id, userId);
    if (!owned) throw new Error('no such automation');
    const runId = store.automations.addRun(owned.id, Date.now(), 'queued', 'manual');
    if (runs.isRunning(owned.chatId)) {
      const queue = pendingManual.get(owned.chatId) || [];
      queue.push({ automationId: owned.id, userId, runId });
      pendingManual.set(owned.chatId, queue);
      return { runId, status: 'queued', chatId: owned.chatId };
    }
    launch(owned, runId, 'manual');
    return { runId, status: 'running', chatId: owned.chatId };
  }

  function drain(chatId: string) {
    if (runs.isRunning(chatId)) return;
    const queue = pendingManual.get(chatId);
    if (!queue?.length) return;
    const next = queue.shift()!;
    if (!queue.length) pendingManual.delete(chatId);
    const automation = store.automations.get(next.automationId, next.userId);
    if (!automation) {
      store.automations.updateRun(next.runId, { status: 'failed', finishedAt: Date.now(), error: 'Automation no longer exists.' });
      queueMicrotask(() => drain(chatId));
      return;
    }
    if (!launch(automation, next.runId, 'manual')) {
      const remaining = pendingManual.get(chatId) || [];
      remaining.unshift(next);
      pendingManual.set(chatId, remaining);
      return;
    }
    if (queue.length) pendingManual.set(chatId, queue);
  }

  function refresh() {
    const now = Date.now();
    for (const automation of store.automations.listAll()) {
      if (!automation.enabled) continue;
      // Recompute stale timestamps on startup or after changes without replaying
      // occurrences missed while the process was down.
      if (!automation.nextRunAt || automation.nextRunAt <= now) {
        try { store.automations.update(automation.id, { nextRunAt: nextSchedule(automation.cron, automation.timezone, now) }, automation.userId); }
        catch (err) { store.automations.update(automation.id, { enabled: false, lastStatus: `invalid schedule: ${err.message}` }, automation.userId); }
      }
    }
  }

  function processDue() {
    if (stopped) return;
    const now = Date.now();
    for (const automation of store.automations.due(now)) {
      const scheduledAt = automation.nextRunAt!; // due() only returns automations with one
      const runId = store.automations.addRun(automation.id, scheduledAt, 'queued');
      let nextRunAt;
      try { nextRunAt = nextSchedule(automation.cron, automation.timezone, scheduledAt); }
      catch (err) {
        store.automations.update(automation.id, { enabled: false, lastStatus: `invalid schedule: ${err.message}`, nextRunAt: null }, automation.userId);
        store.automations.updateRun(runId, { status: 'failed', finishedAt: now, error: err.message });
        continue;
      }
      store.automations.update(automation.id, { nextRunAt }, automation.userId);
      if (runs.isRunning(automation.chatId)) {
        store.automations.updateRun(runId, { status: 'skipped', finishedAt: now, error: 'Target chat was already running.' });
        continue;
      }
      launch(automation, runId);
    }
    arm();
  }

  /** (Re)sets the timer for the next due automation. Call after any change. */
  function arm() {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    refresh();
    const next = store.automations.nextDue();
    if (next == null) { timer = null; return; }
    timer = setTimeout(processDue, Math.max(25, Math.min(2_147_000_000, next - Date.now())));
    timer.unref?.();
  }

  function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
  }

  store.automations.recoverRuns();
  return { arm, trigger, drain, stop };
}
