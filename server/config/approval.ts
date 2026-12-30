/**
 * Which tool calls wait for the user before they run.
 *
 * The model decides what to call; this decides whether that decision is final.
 * Reading is free -- the system prompt tells the model to look things up
 * without asking -- so the default only stops calls that can change something.
 * "Can change something" comes from the tool itself: MCP tools declare it with
 * the readOnlyHint annotation. A tool that says nothing is assumed to write. That is the cautious reading,
 * and "always allow" on the prompt is one click for a tool that is trusted.
 *
 *   'writes'  ask before any call not declared read-only (default)
 *   'all'     ask before every call
 *   'off'     never ask
 *
 * Built-in tools (expand_context, read_document, manage_automation) are the
 * harness's own and always run; everything here applies to MCP tools. The one
 * exception is a built-in that edits the MCP servers themselves (manage_mcp):
 * it is gated, and asks before any call that changes something. A call that
 * would change what an assistant may read or who may read it (manage_assistant)
 * asks every time, even once the tool was set to "always allow".
 *
 * Per-tool overrides win over the mode: `confirmTools` always asks,
 * `autoApproveTools` never does.
 */
/** The part of the config approvals read. */
export interface ApprovalConfig { toolApproval?: string; confirmTools?: string[]; autoApproveTools?: string[] }

/** What approvals ask the tool hub (mcp.js) about a tool. */
export interface ToolFacts {
  isLocal?(name: string): boolean;
  isGated?(name: string, args: unknown): boolean;
  /** A built-in's call that asks every time: "always allow" does not cover it. */
  alwaysAsks?(name: string, args: unknown): boolean;
  isReadOnly?(name: string, args: unknown): boolean;
}

/** 'ask' or 'auto' for one concrete call. */
export function approvalFor(cfg: ApprovalConfig, hub: ToolFacts | null | undefined, name: string, args?: unknown): 'ask' | 'auto' {
  // The harness's own tools are part of the harness, not third-party code:
  // they never ask, whatever the mode or overrides say. Approval is for MCP.
  if (hub?.isLocal?.(name)) {
    if (hub.alwaysAsks?.(name, args)) return 'ask';
    if (!hub.isGated?.(name, args)) return 'auto';
    // manage_mcp can add a server that runs a command on this machine, so it
    // asks even when the mode is 'off'. Only an explicit per-tool "auto" skips it.
    return (cfg.autoApproveTools || []).includes(name) ? 'auto' : 'ask';
  }
  if ((cfg.confirmTools || []).includes(name)) return 'ask';
  if ((cfg.autoApproveTools || []).includes(name)) return 'auto';
  // Missing means off, not the config default: a caller that builds its own
  // cfg (tests, evals) has no one to ask and must not stall waiting for one.
  const mode = cfg.toolApproval || 'off';
  if (mode === 'off') return 'auto';
  if (mode === 'all') return 'ask';
  return hub?.isReadOnly?.(name, args) ? 'auto' : 'ask';
}

/** Workspace requirements that an assistant or an individual approval cannot relax. */
export function mandatoryApproval(cfg: ApprovalConfig, hub: ToolFacts, name: string, args: unknown, workspaceAll: boolean, roleApproval?: string): boolean {
  if (hub.isLocal?.(name)) {
    if (hub.alwaysAsks?.(name, args)) return true;
    return Boolean(hub.isGated?.(name, args) && !(cfg.autoApproveTools || []).includes(name));
  }
  return (cfg.confirmTools || []).includes(name) || workspaceAll || roleApproval === 'all'
    || (roleApproval === 'writes' && !hub.isReadOnly?.(name, args));
}

/** The per-tool override the MCP page shows: 'ask', 'auto' or 'default'. */
export function overrideFor(cfg: ApprovalConfig, name: string): 'ask' | 'auto' | 'default' {
  if ((cfg.confirmTools || []).includes(name)) return 'ask';
  if ((cfg.autoApproveTools || []).includes(name)) return 'auto';
  return 'default';
}

/** The config patch that sets one tool's override. */
export function setOverride(cfg: ApprovalConfig, name: string, policy: string): { confirmTools: string[]; autoApproveTools: string[] } {
  const confirm = new Set(cfg.confirmTools || []);
  const auto = new Set(cfg.autoApproveTools || []);
  confirm.delete(name);
  auto.delete(name);
  if (policy === 'ask') confirm.add(name);
  if (policy === 'auto') auto.add(name);
  return { confirmTools: [...confirm], autoApproveTools: [...auto] };
}
