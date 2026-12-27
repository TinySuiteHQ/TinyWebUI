/**
 * Which tools one conversation leaves out, of those it could use. Only
 * exclusions are kept, so a tool added later is there from the start, and a
 * server switched off keeps the choices made about its single tools. A name
 * nothing answers to now (a server that is down, a tool another model has)
 * stays: it counts again when the thing it names is back.
 */
export interface ToolPrefs {
  disabledServers: string[];
  /** Full names, as the model sees them: `server__tool`, or a built-in's own. */
  disabledTools: string[];
}

export const noToolPrefs = (): ToolPrefs => ({ disabledServers: [], disabledTools: [] });
export const hasToolPrefs = (p: ToolPrefs | null | undefined): p is ToolPrefs => Boolean(p && (p.disabledServers.length || p.disabledTools.length));

const MAX_NAMES = 1000;
const names = (v: unknown): string[] | null => (v === undefined ? []
  : Array.isArray(v) && v.length <= MAX_NAMES && v.every((n) => typeof n === 'string' && n && n.length <= 200) ? [...new Set(v as string[])] : null);

/** Preferences from outside (a request, a stored column, a backup), or null when they are not that. */
export function readToolPrefs(value: unknown): ToolPrefs | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const disabledServers = names(v.disabledServers), disabledTools = names(v.disabledTools);
  return disabledServers && disabledTools ? { disabledServers, disabledTools } : null;
}

/** Whether a conversation with these preferences leaves the tool out; `server` is the one it comes from, null for a built-in. */
export const leavesOut = (p: ToolPrefs, tool: string, server: string | null): boolean =>
  p.disabledTools.includes(tool) || (server !== null && p.disabledServers.includes(server));
