/*
 * The route table's shapes. Each file in this folder exports a factory that
 * takes the part of RouteDeps it uses and returns a list of routes; server.js
 * concatenates them into the one table that is both dispatch and permission.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Auth, SignedIn } from '../access/auth_gate.ts';
import type { Feature } from '../access/policy.ts';
import type { Store } from '../store/index.ts';
import type { UserRole } from '../store/users.ts';
import type { Config, ConfigSource, McpServers, McpServerSpec } from '../config/config.ts';
import type { McpHub } from '../mcp.ts';
import type { Retrieval } from '../retrieval/retrieval.ts';
import type { Runs } from '../chat/runs.ts';
import type { Scheduler } from '../automations/scheduler.ts';
import type { ToolDef } from '../harness/types.ts';
import type { ConfigReply, McpTestReply, ProviderHealthReply, ToolsReply } from '../../shared/api.ts';

export interface RouteContext<A extends Auth = Auth> {
  req: IncomingMessage;
  res: ServerResponse;
  auth: A;
  url: URL;
  /** The path pattern's capture groups. */
  params: string[];
}

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/** Behind a feature: only someone holding it gets here, so `auth` has a scope. */
interface FeatureRoute {
  method: Method;
  path: RegExp;
  feature: Feature;
  handle(ctx: RouteContext<SignedIn>): unknown;
}

/** Open to whoever the auth gate let through, signed in or not. */
interface OpenRoute {
  method: Method;
  path: RegExp;
  feature: null;
  handle(ctx: RouteContext): unknown;
}

/** Every route declares `feature`; leaving it out does not compile. */
export type Route = FeatureRoute | OpenRoute;

/** The tools panel payload: the hub's inventory, each server tool with its approval override. */
export type ToolsView = ToolsReply;

/**
 * What route groups may ask for (routeTable in server.ts). config and hub
 * change at runtime, so they are read through accessors.
 */
export interface RouteDeps {
  store: Store;
  runs: Runs;
  scheduler: Scheduler;
  retrieval: Retrieval;
  source: ConfigSource;
  version: string;
  config(): Config;
  hub(): McpHub;
  saveConfig(patch: Record<string, unknown>, by?: string): Config;
  refreshConfig(): void;
  auditMcp(by: string, before: string, change?: { action: string; name: string }): void;
  /** Follows a saved mcp.json, reconnecting what changed; `also` names servers to reconnect regardless. */
  applyServers(servers: McpServers, also?: string[]): Promise<void>;
  /** Connects a server on the side, says what it offers, and closes it again. */
  testServer(name: string, spec: McpServerSpec, signal?: AbortSignal): Promise<McpTestReply>;
  multiUser(): boolean;
  /** The model a turn uses; `chat` is the chat it runs in, whose own model wins while the role still allows it. */
  modelFor(userId: string | null | undefined, role: UserRole | null | undefined, chat?: { model: string | null } | null): string;
  instructionsFor(userId: string | null | undefined): string | null;
  toolsFor(features: Set<string>): ToolDef[];
  toolsView(): ToolsView;
  providerHealth(): ProviderHealthReply;
  configFor(auth: Auth): ConfigReply;
}
