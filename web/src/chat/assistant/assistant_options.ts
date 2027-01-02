import type { ApprovalPreset, MemoryMode } from '../../../../shared/assistant.ts';
import type { ToolApproval } from '../../../../shared/settings.ts';

export const MCP_WORDS: Record<ToolApproval, string> = { all: 'Ask every time', writes: 'Ask before changes', off: 'Allow automatically' };
export const REPLIES = [
  { key: 'replyPass', workspace: 'assistantReplyPass', label: 'Short replies', on: 'Shorten long replies', off: 'Keep full replies', hint: 'Shortening uses an extra request. Show work reveals the full reply.' },
  { key: 'noEmDashes', workspace: 'assistantNoEmDashes', label: 'Em dashes', on: 'Replace', off: 'Keep', hint: 'Replace em dashes with other punctuation.' },
  { key: 'screenshots', workspace: 'assistantScreenshots', label: 'Page screenshots', on: 'Show while browsing', off: 'Don’t show', hint: 'Show live browser previews when available.' }
] as const;
export const APPROVAL_WORDS: Record<ApprovalPreset, [string, string]> = {
  workspace: ['MCP rules', 'Follow the workspace rules for connected tools. Saving a memory does not ask, and neither does changing or deleting one in its own memory.'],
  'ask-writes': ['Ask before changes', 'Allow read-only tools. Ask before other calls, including ones with unknown effects.'],
  'ask-all': ['Ask every time', 'Ask before each call to a connected server.'],
  never: ['Allow automatically', 'Let connected tools run without asking whenever workspace rules permit.']
};
export const MEMORY_WORDS: Record<MemoryMode, { title: string, summary: string }> = {
  shared: { title: 'Shared memory', summary: 'Uses shared memory.' },
  own: { title: 'Own memory', summary: 'Keeps its own memory.' },
  none: { title: 'No memory', summary: 'Has no long-term memory.' }
};

