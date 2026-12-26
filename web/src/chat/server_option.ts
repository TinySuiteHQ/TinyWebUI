/** An MCP server as something to pick (ui/MultiPick.vue): its tool count, or why it has none right now. */
import type { ToolsReply } from '../../../shared/api.ts';
import type { PickOption } from '../ui/MultiPick.vue';

export function serverOption(s: ToolsReply['servers'][number]): PickOption {
  if (s.status === 'ok') return { value: s.name, note: `${s.tools.length} ${s.tools.length === 1 ? 'tool' : 'tools'}` };
  return s.status === 'disabled'
    ? { value: s.name, note: 'Disabled', warn: 'Turned off for everyone' }
    : { value: s.name, note: 'Offline', warn: 'Not connected right now' };
}
