import { isImageTool } from '../../shared/image_models.ts';
import { MANAGE_AUTOMATION } from '../automations/automation.ts';
import { MANAGE_ASSISTANT } from '../assistant/assistant_tool.ts';
import { resolveRef } from '../tools/references.ts';
import { toWire, type Store } from '../store/index.ts';
import type { NewMessage } from '../store/messages.ts';
import { approvalFor, mandatoryApproval } from '../config/approval.ts';
import type { Config } from '../config/config.ts';
import { runHooks, type Delivered, type Hook } from '../harness/agent.ts';
import type { ChatMessage, Emit, ToolCall } from '../harness/types.ts';
import type { McpHub } from '../mcp.ts';
import type { AskOutcome, AskRequest, ToolArgs, UserImage } from '../tools/types.ts';
import { digest } from './compact.ts';
import { EVENT } from '../../shared/events.ts';
import type { SearchAs } from '../../shared/assistant.ts';
import { declinedResult } from '../../shared/declined.ts';

/** What a tool hook is handed (see the lifecycle hooks in harness/agent.js). */
export interface CallContext { name: string; args: ToolArgs; call: ToolCall; round: number; signal?: AbortSignal }
export interface TurnContext { round: number; assistant: ChatMessage; results: Delivered<StoredToolMessage>[]; signal?: AbortSignal }

export interface Hooks {
  beforeToolCall?: Hook<CallContext, { block?: unknown }>[];
  afterToolCall?: Hook<CallContext & { result: unknown }, { result?: unknown; stop?: boolean }>[];
  afterTurn?: Hook<TurnContext, { stop?: boolean }>[];
}

export type ApprovalDecision = 'allow' | 'always' | 'deny';
export type Approve = (call: { id: string; name: string; args: ToolArgs; allowAlways: boolean }) => Promise<ApprovalDecision>;

/** A tool result as stored and handed back: `compacted` when only its stub goes to the model. */
export type StoredToolMessage = NewMessage & { compacted?: true };

/**
 * A call that will not run (`result`), or one that will (`run`). `name` is
 * the tool it resolved to, which can be longer than the name the model wrote.
 */
interface Prepared { name: string; args: ToolArgs; result?: unknown; run?: CallContext; pictures?: UserImage[] }

/**
 * Key for spotting a repeated call. Keys are sorted at every depth: a flat
 * replacer list would also act as a whitelist on nested objects and collapse
 * {q:{text:"a"}} and {q:{text:"b"}} into the same key.
 */
function stableKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .map((k) => `${JSON.stringify(k)}:${stableKey((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

/**
 * TinyWebUI's tool policy, as the loop's `executeToolBatch`: argument
 * validation, duplicate suppression, approvals, MCP dispatch, artifacts and
 * stubbing. State that spans the turn (seen calls, "always allow") lives in
 * the closure, so one executor serves exactly one turn.
 */
export function toolExecutor({ cfg, images, chatId, userId = null, store, hub, offered = null, policy = null, workspaceAll = cfg.toolApproval === 'all', roleApproval, screenshots = false, persona = null, searchAs = [], emit, unattended, approve, askUser, footer: roundFooter, hooks, signal }: {
  // Pictures tools make for the person (browser screenshots) stream to the page: the assistant chat's, when on.
  screenshots?: boolean;
  // An assistant with memory of its own: per-person servers see it as this identity, not the person's (McpHub.clientFor).
  persona?: string | null;
  // Which of the person's other conversations its tools may read (assistant/chat_access.ts).
  searchAs?: readonly SearchAs[];
  images?: import('../tools/image_tool.ts').ImageRun;
  cfg: Config; chatId: string; userId?: string | null; store: Store; hub: McpHub; emit: Emit; unattended: boolean;
  // The names of the tools this turn offered the model; a call to any other is refused (null: all).
  offered?: string[] | null;
  // A chat's own approval rule, over the deployment's: 'ask' or 'auto' decides, null defers (the assistant's, assistant.ts).
  workspaceAll?: boolean; roleApproval?: string;
  policy?: ((name: string, args: ToolArgs) => 'ask' | 'auto' | null) | null;
  approve: Approve | null; askUser: ((request: AskRequest) => Promise<AskOutcome>) | null;
  footer: (round: number) => string; hooks: Hooks; signal?: AbortSignal;
}) {
  const toolCtx = { imageRun: images, signal, store, chatId, userId, persona, searchAs, budget: cfg.expandCharBudget || 8000, unattended, askUser: unattended ? null : askUser };
  // Same tool name + same args, seen earlier in this turn, on a tool that has
  // declared its result depends only on its arguments: re-running it only burns
  // a round. Tracked by round so the model can be told exactly when it already
  // did this. Anything else -- a browser snapshot after a click, a list after a
  // create -- is run again, because its answer may well have changed.
  const seenCalls = new Map<string, number>();
  // "Always allow" is saved by the server, but this turn's cfg is a snapshot
  // taken before it; remembered here so the next call in the turn doesn't ask.
  const allowedNow = new Set<string>();

  // Set by an afterToolCall hook; honoured once the batch is complete.
  let stop = false;

  /** Resolve the target of an approval before showing it to the user. */
  const gate = async (name: string, args: ToolArgs, id: string) => {
    const image = isImageTool(name) ? images?.prepare(name,args) : undefined;
    if (isImageTool(name) && !image) return 'deny';
    const allowAlways = !image?.ask && !mandatoryApproval(cfg, hub, name, args, workspaceAll, roleApproval);
    if (allowAlways && (allowedNow.has(name) || (policy?.(name, args) ?? approvalFor(cfg, hub, name, args)) === 'auto')) return 'allow';
    if (unattended) return 'unattended';
    if (!approve) return 'deny';
    // Show the actual target and pin its permanent ID before waiting. A model
    // supplied name is never evidence of what a reference points to.
    let preview = args;
    if ((args.action === 'delete' || args.action === 'update') && (name === MANAGE_AUTOMATION || name === MANAGE_ASSISTANT)) {
      const target = name === MANAGE_AUTOMATION
        ? resolveRef('automation', store.automations.list(userId), args.id)
        : resolveRef('assistant', store.assistants.visible(userId), args.id);
      if (!target) return 'missing';
      args.id = target.id;
      preview = { ...args, target: 'def' in target ? target.def.name : target.name };
    }
    emit({ type: EVENT.APPROVAL, id, name, args: preview, allowAlways, ...(image ? { image: image.preview } : {}) });
    const picked = await approve({ id, name, args: preview, allowAlways });
    const decision = !allowAlways && picked === 'always' ? 'allow' : picked;
    emit({ type: EVENT.APPROVAL_DONE, id, name, decision });
    if (decision === 'always') allowedNow.add(name);
    return decision === 'always' || decision === 'allow' ? 'allow' : 'deny';
  };

  const STOPPED = 'Error: the run was stopped before this call finished.';

  /** Approval, as the first beforeToolCall hook. */
  const approval = async ({ name, args, call }: CallContext) => {
    const decision = await gate(name, args, call.id);
    if (decision === 'missing') return { block: 'Error: target not found or ambiguous. List available items and use an exact ID.' };
    if (decision === 'unattended') {
      return {
        block: `Error: "${name}" needs the user's approval before it runs, and this is an`
          + ' unattended scheduled run with no one to ask, so it was not called. Finish what'
          + ' you can without it and say in your result that it still needs doing.'
      };
    }
    if (decision === 'deny') {
      return { block: declinedResult(name) };
    }
    return undefined;
  };
  const before = [approval, ...(hooks.beforeToolCall || [])];

  /** Runs the afterToolCall chain; a failing hook leaves the result as it stood. */
  const after = async (ctx: CallContext & { result: unknown }) => {
    try {
      await runHooks(hooks.afterToolCall, ctx, (o) => {
        if (o.result !== undefined) ctx.result = o.result;
        if (o.stop) stop = true;
        return false;
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      emit({ type: EVENT.NOTICE, text: `Tool result hook failed for "${ctx.name}" (${err.message}); result kept as returned.` });
    }
    return ctx.result;
  };

  /**
   * Everything that has to happen before a call may run: argument checks,
   * duplicate suppression and the beforeToolCall chain (approval included).
   * Returns `{ args, result }` for a call that will not run, `{ args, run }`
   * for one that will.
   */
  const prepare = async (call: ToolCall, round: number): Promise<Prepared> => {
    // Resolved first, so approval, the hooks, duplicate tracking and the call
    // itself all see the tool's full name: a bare `search` is approved (and
    // "always allow" saved) as `tinysearch__search`, never as `search`. A
    // name that is no tool is answered here, before anyone is asked to
    // approve a call that could never run.
    const resolved = hub.resolve?.(call.function.name, offered) ?? { name: call.function.name };
    const name = 'name' in resolved ? resolved.name : call.function.name;
    let args: ToolArgs = {};
    let badArgs: string | null = null;
    try { args = call.function.arguments ? JSON.parse(call.function.arguments) : {}; }
    catch (err) { badArgs = err.message; }
    if (!badArgs && (args === null || typeof args !== 'object' || Array.isArray(args))) {
      badArgs = 'arguments must be a JSON object';
    }
    emit({ type: EVENT.TOOL_CALL, id: call.id, name, args: badArgs ? {} : args });

    if ('error' in resolved) return { name, args: badArgs ? {} : args, result: resolved.error };
    if (badArgs) {
      // Never run a tool on arguments the model did not write. Falling back
      // to {} quietly runs it on its defaults, and the model then reasons as
      // if its own arguments had been used.
      return {
        name,
        args: {},
        result: `Error: the arguments for "${name}" were not valid JSON (${badArgs}), so the`
          + ' tool was not called. Retry with a well-formed JSON object.'
      };
    }
    const dupKey = `${name}:${stableKey(args)}`;
    const seenRound = isImageTool(name) || hub.isIdempotent?.(name) ? seenCalls.get(dupKey) : undefined;
    if (seenRound !== undefined) {
      return {
        name,
        args,
        result: `Skipped: this is an identical call to "${name}" with the same arguments`
          + ` already made in round ${seenRound + 1} of this turn, and this tool returns the same`
          + ' result for the same arguments. Reuse what you got back then.'
      };
    }
    const ctx: CallContext = { name, args, call, round, signal };
    let blocked: string | null = null;
    try {
      await runHooks(before, ctx, (o) => {
        if (o.block === undefined) return false;
        blocked = String(o.block);
        return true;
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      // A policy check that cannot decide must not let the call through.
      emit({ type: EVENT.NOTICE, text: `Tool policy hook failed for "${name}" (${err.message}); call not run.` });
      blocked = `Error: a policy check for "${name}" failed (${err.message}), so the tool was not`
        + ' called. Continue without it.';
    }
    if (blocked !== null) return { name, args, result: blocked };
    seenCalls.set(dupKey, round);
    return { name, args, run: ctx };
  };

  /**
   * Runs one prepared call and its afterToolCall chain. A stop abandons it
   * rather than waiting on a tool that may never answer; the call still gets
   * a result, so the transcript stays valid.
   */
  const run = async (ctx: CallContext, pictures: UserImage[]) => {
    if (signal?.aborted) return STOPPED;
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<typeof STOPPED>((r) => {
      onAbort = () => r(STOPPED);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      // A picture for the person goes out tagged with its call.
      const onImage = screenshots && !unattended
        ? (img: UserImage) => emit({ type: EVENT.SCREENSHOT, id: ctx.call.id, mime: img.mime, data: img.data })
        : null;
      // The model's copy is held for the next request's tail, never stored:
      // only the run that made it sends it, so it costs no cache to drop.
      const onModelImage = (img: UserImage) => { pictures.push(img); };
      const result = await Promise.race([hub.call(ctx.name, ctx.args, { ...toolCtx, onImage, onModelImage }), stopped]);
      if (result === STOPPED) return result;
      return await after({ ...ctx, result });
    } catch (err) {
      if (signal?.aborted) return STOPPED;
      throw err;
    } finally {
      signal?.removeEventListener('abort', onAbort!);
    }
  };

  const execute = async (calls: ToolCall[], { round }: { round: number }): Promise<Delivered<StoredToolMessage>[]> => {
    // Every call is checked and approved before any of them runs, so no
    // write can start while a later call in the batch still waits on the user.
    const prepared: Prepared[] = [];
    // The assistant turn holding these calls is already stored, so a Stop that
    // lands while one waits for approval must still answer all of them.
    for (const call of calls) {
      try {
        prepared.push(signal?.aborted ? { name: call.function.name, args: {}, result: STOPPED } : await prepare(call, round));
      } catch (err) {
        if (!signal?.aborted) throw err;
        prepared.push({ name: call.function.name, args: {}, result: STOPPED });
      }
    }

    // One sequential call makes the whole batch sequential: deterministic, and
    // no guessing at which calls could safely overlap it.
    const parallel = prepared.every((p) => !p.run || hub.executionMode?.(p.run.name) === 'parallel');
    const finish = async (p: Prepared, call: ToolCall) => {
      if (p.run) p.result = await run(p.run, p.pictures = []);
      emit({ type: EVENT.TOOL_RESULT, id: call.id, name: p.name, result: p.result });
    };
    if (parallel) await Promise.all(prepared.map((p, i) => finish(p, calls[i])));
    else for (const [i, p] of prepared.entries()) await finish(p, calls[i]);

    // Persisted in the order the model made the calls, whatever order they finished in.
    const out: Delivered<StoredToolMessage>[] = [];
    for (const [i, call] of calls.entries()) {
      const { name, args, result, pictures } = prepared[i];

      const text = String(result);
      // Every tool result becomes an artifact, whatever tool produced it. This
      // is the one thing that makes compaction possible later: content can only
      // leave the window safely if the stub left behind can bring it back. The
      // artifact keeps the raw output; the budget footer is harness chatter.
      const artifactId = store.messages.addArtifact(chatId, { toolName: name, args, content: text });
      const footer = i === calls.length - 1 ? roundFooter(round) : '';
      const msg: NewMessage & { content: string } = { role: 'tool', tool_call_id: call.id, content: text + footer, artifact_id: artifactId };

      // The tool row replays the receipt in its own turn. Statistics counts the
      // auxiliary request only, including when a run ended before this point.
      const receipt = images?.usageFor(args);
      if (receipt) {
        msg.usage = receipt;
        emit({ type: EVENT.USAGE, usage: receipt });
      }

      // Two caps. Past `maxInlineChars` a result is stubbed for every LATER
      // turn: the round that asked for it still reads it whole, since a head and
      // a tail leave no way to aim a grep at the middle and blind paging costs
      // more rounds than the inline text ever cost in tokens. Past
      // `maxTurnChars` it is stubbed even for this turn, because a result that
      // size would be resent in full on every remaining round and can blow the
      // window on its own. The turn cap is an append and costs no cache. The
      // inline cap is not: the next turn swaps full text for the stub, which
      // is a rewrite -- runChat opens any due epoch on that same turn so the
      // conversation pays for one cold request, not two.
      const inlineCap = cfg.maxInlineChars || 0;
      const turnCap = cfg.maxTurnChars || 0;
      const overTurn = turnCap > 0 && text.length > turnCap;
      if (overTurn || (inlineCap > 0 && text.length > inlineCap)) {
        msg.stub_text = digest({ id: artifactId, tool_name: name, content: text }) + (overTurn ? footer : '');
      }

      store.messages.add(chatId, msg);
      out.push({
        wire: toWire(overTurn ? msg : { ...msg, stub_text: null }),
        message: msg.stub_text ? { ...msg, compacted: true as const } : msg,
        ...(pictures?.length ? { pictures } : {})
      });
    }
    return out;
  };

  return { execute, stopRequested: () => stop };
}
