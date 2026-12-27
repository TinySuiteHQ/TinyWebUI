/**
 * Tries an MCP server's configuration without keeping it: a hub of its own,
 * connected, asked for its tools, and closed. The running hub never sees it.
 * For a local server this starts its program on this machine, which is why
 * only someone who could save the entry may test it (routes/mcp.ts).
 */
import { McpHub } from './mcp.ts';
import { scrub } from './config/mcp_edit.ts';
import type { McpServerSpec } from './config/config.ts';
import type { McpTestReply } from '../shared/api.ts';

// Long enough for npx or uvx to fetch a package it has not run before.
export const TEST_TIMEOUT_MS = 90_000;

export async function testServer(name: string, spec: McpServerSpec, { dataDir, secret, signal, timeoutMs = TEST_TIMEOUT_MS }: {
  dataDir: string; secret: (server: string, name: string) => string; signal?: AbortSignal; timeoutMs?: number;
}): Promise<McpTestReply> {
  // Hidden tools are listed too: this is where someone finds out what there is to hide.
  const { disabled: _off, hiddenTools: _hidden, ...tried } = spec;
  const hub = new McpHub({ [name]: tried }, { dataDir, secret });
  let timer: NodeJS.Timeout | undefined;
  const stopped = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(`it did not answer within ${Math.round(timeoutMs / 1000)} seconds`), timeoutMs);
    signal?.addEventListener('abort', () => resolve('the test was cancelled'), { once: true });
  });
  try {
    const gaveUp = await Promise.race([hub.connect().then(() => null), stopped]);
    const [row] = hub.inventory().servers;
    const ok = !gaveUp && row?.status === 'ok';
    const error = ok ? null : gaveUp ?? row?.error ?? 'it did not connect';
    return {
      ok, error: error && scrub(error, spec), install: row?.install ?? null,
      tools: ok ? [...hub.routes].map(([flat, r]) => ({ name: r.tool, description: hub.tools.find((t) => t.function.name === flat)?.function.description ?? '' })) : []
    };
  } finally {
    clearTimeout(timer);
    // Not waited for: a program that ignores its closed input takes a while to be stopped.
    void hub.close();
  }
}
