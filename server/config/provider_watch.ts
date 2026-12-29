/**
 * Background model-provider health and discovery.
 *
 * The heartbeat is a GET of the endpoint's free /models listing: no chat
 * completion is sent, so a paid provider is not charged tokens by it. The
 * first successful check after startup, after the endpoint was offline, or
 * after its listing changes runs the same Discover merge the Models page uses.
 */
import type { Config } from './config.ts';
import type { DiscoverReply, ProviderHealth, ProviderHealthReply } from '../../shared/api.ts';
import { discoverModels } from './discovery.ts';
import { mergeCatalogModels } from './catalog_merge.ts';
import { logger } from '../log.ts';

export const PROVIDER_WATCH_INTERVAL_MS = 3000;
const HEARTBEAT_TIMEOUT_MS = 2500;
const log = logger('providers');

interface Endpoint {
  key: string;
  connector: string;
  label: string;
  baseUrl: string;
  apiKey: string;
  signature: string;
}

interface TrackedHealth extends ProviderHealth {
  endpointSig: string;
}

interface Seen {
  endpointSig: string;
  online: boolean;
  modelSig: string | null;
}

export interface ProviderWatchOptions {
  /** The latest config, including live connectors and their resolved keys. */
  config(): Config;
  /** Persist a model catalog patch; the caller updates its in-memory config. */
  save(patch: Record<string, unknown>, by?: string): void;
  /** False when models or connectors are set in code or the deployment is frozen. */
  writable(): boolean;
  /** Injection point for tests; the app uses /models with a short timeout. */
  discover?(baseUrl: string, apiKey: string): Promise<DiscoverReply>;
  intervalMs?: number;
  timeoutMs?: number;
}

function modelSignature(models: DiscoverReply['models']): string {
  return JSON.stringify([...models]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((m) => [m.id, m.label || '', m.contextWindow ?? null, m.maxOutputTokens ?? null, m.images ?? null]));
}

function classify(reply: DiscoverReply): ProviderHealth {
  if (reply.reachable === false || (reply.reachable === undefined && !reply.supported && reply.error && reply.status === undefined)) {
    return { state: 'offline', error: reply.error || 'the endpoint could not be reached' };
  }
  if (reply.status === 401 || reply.status === 403 || (reply.status !== undefined && reply.status >= 500)) {
    return { state: 'offline', error: reply.error || `HTTP ${reply.status}` };
  }
  if (reply.supported) return { state: 'online', discoverable: true };
  return { state: 'online', discoverable: false, error: reply.error || 'the endpoint did not return a model list' };
}

export class ProviderWatch {
  private readonly options: ProviderWatchOptions;
  private readonly discover: (baseUrl: string, apiKey: string) => Promise<DiscoverReply>;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly statuses = new Map<string, TrackedHealth>();
  private readonly seen = new Map<string, Seen>();
  private revision = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private started = false;
  private stopped = false;

  constructor(options: ProviderWatchOptions) {
    this.options = options;
    this.intervalMs = options.intervalMs ?? PROVIDER_WATCH_INTERVAL_MS;
    this.timeoutMs = options.timeoutMs ?? HEARTBEAT_TIMEOUT_MS;
    this.discover = options.discover ?? ((baseUrl, apiKey) =>
      discoverModels(baseUrl, apiKey, { timeoutMs: this.timeoutMs }));
  }

  private endpoints(cfg: Config): Endpoint[] {
    const out: Endpoint[] = [];
    const defaultUrl = (cfg.baseUrl || '').trim();
    if (defaultUrl) {
      const apiKey = cfg.apiKey || '';
      out.push({ key: 'default', connector: '', label: 'Default connection', baseUrl: defaultUrl, apiKey, signature: `${defaultUrl}\0${apiKey}` });
    }
    for (const connector of cfg.connectors || []) {
      const id = (connector.id || '').trim();
      const baseUrl = (connector.baseUrl || '').trim();
      if (!id || !baseUrl) continue;
      const apiKey = connector.apiKey || '';
      out.push({
        key: `connector:${id}`, connector: id, label: connector.label || id,
        baseUrl, apiKey, signature: `${baseUrl}\0${apiKey}`
      });
    }
    return out;
  }

  /** The page's provider health, restricted to endpoints that still exist. */
  status(): ProviderHealthReply {
    const providers: Record<string, ProviderHealth> = {};
    for (const endpoint of this.endpoints(this.options.config())) {
      const tracked = this.statuses.get(endpoint.key);
      if (!tracked || tracked.endpointSig !== endpoint.signature) {
        providers[endpoint.key] = { state: 'checking' };
        continue;
      }
      const health: ProviderHealth = { state: tracked.state };
      if (tracked.discoverable !== undefined) health.discoverable = tracked.discoverable;
      if (tracked.error !== undefined) health.error = tracked.error;
      if (tracked.models !== undefined) health.models = tracked.models;
      if (tracked.checkedAt !== undefined) health.checkedAt = tracked.checkedAt;
      providers[endpoint.key] = health;
    }
    return { enabled: true, intervalMs: this.intervalMs, catalogRevision: this.revision, providers };
  }

  async tick(): Promise<void> {
    const cfg = this.options.config();
    const endpoints = this.endpoints(cfg);
    const keys = new Set(endpoints.map((e) => e.key));
    for (const key of [...this.statuses.keys()]) if (!keys.has(key)) this.statuses.delete(key);
    for (const key of [...this.seen.keys()]) if (!keys.has(key)) this.seen.delete(key);
    for (const endpoint of endpoints) {
      const current = this.statuses.get(endpoint.key);
      if (!current || current.endpointSig !== endpoint.signature) {
        this.statuses.set(endpoint.key, { state: 'checking', endpointSig: endpoint.signature });
      }
      const seen = this.seen.get(endpoint.key);
      if (seen && seen.endpointSig !== endpoint.signature) this.seen.delete(endpoint.key);
    }

    const replies = await Promise.all(endpoints.map(async (endpoint) => {
      try {
        return { endpoint, reply: await this.discover(endpoint.baseUrl, endpoint.apiKey) };
      } catch (err) {
        return {
          endpoint,
          reply: { supported: false, models: [], error: (err as Error).message, reachable: false } as DiscoverReply
        };
      }
    }));
    if (this.stopped) return;

    const cfgNow = this.options.config();
    const endpointsNow = new Map(this.endpoints(cfgNow).map((endpoint) => [endpoint.key, endpoint]));
    const results: { endpoint: Endpoint; reply: DiscoverReply; health: ProviderHealth; previous?: TrackedHealth; modelSig: string | null; needs: boolean; merged: boolean }[] = [];

    for (const { endpoint, reply } of replies) {
      const current = endpointsNow.get(endpoint.key);
      if (!current || current.signature !== endpoint.signature) continue;
      const previous = this.statuses.get(endpoint.key);
      const health = { ...classify(reply), checkedAt: Date.now() };
      if (health.state === 'online' && health.discoverable) health.models = reply.models.length;
      this.statuses.set(endpoint.key, { ...health, endpointSig: current.signature });

      const modelSig = health.state === 'online' && health.discoverable ? modelSignature(reply.models) : null;
      const seen = this.seen.get(endpoint.key);
      const needs = modelSig !== null && (!seen || seen.endpointSig !== current.signature || seen.online !== true || seen.modelSig !== modelSig);
      results.push({ endpoint: current, reply, health, previous, modelSig, needs, merged: false });

      if (previous?.state !== health.state) {
        if (health.state === 'online') log.info(`provider ${current.label} online${health.discoverable === false ? ' (no model list)' : ''}`);
        else log.warn(`provider ${current.label} offline: ${health.error || 'no response'}`);
      }
    }

    let saveFailed = false;
    const toMerge = results.filter((r) => r.needs && r.health.state === 'online' && r.health.discoverable);
    if (toMerge.length && this.options.writable()) {
      let models = cfgNow.models;
      let model = cfgNow.model;
      let any = false;
      for (const result of toMerge) {
        const merged = mergeCatalogModels(models, model, result.endpoint.connector, result.reply.models);
        models = merged.models;
        model = merged.model;
        result.merged = merged.changed;
        if (!merged.changed) continue;
        any = true;
        const counts = [
          merged.added ? `${merged.added} added` : '',
          merged.updated ? `${merged.updated} updated` : '',
          merged.removed ? `${merged.removed} removed` : ''
        ].filter(Boolean);
        log.info(`provider ${result.endpoint.label} discovery: ${counts.length ? counts.join(' · ') : 'default updated'}`);
      }
      if (any) {
        try {
          this.options.save({ models, model }, 'auto-discover');
          this.revision++;
        } catch (err) {
          saveFailed = true;
          log.warn(`provider discovery could not save: ${(err as Error).message}`);
        }
      }
    }

    for (const result of results) {
      if (result.merged && saveFailed) continue;
      this.seen.set(result.endpoint.key, {
        endpointSig: result.endpoint.signature,
        online: result.health.state === 'online',
        modelSig: result.health.state === 'online' && result.health.discoverable ? result.modelSig : null
      });
    }
  }

  private launch(): void {
    const run = this.run().catch((err) => {
      log.warn(`provider watch failed: ${(err as Error).message}`);
      if (!this.stopped) this.schedule();
    });
    this.running = run;
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.stopped) this.launch();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  private async run(): Promise<void> {
    await this.tick();
    if (!this.stopped) this.schedule();
  }

  /** Check now and then every interval, with no overlapping probes. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.launch();
  }

  async stop(): Promise<void> {
    this.started = false;
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    await this.running;
  }
}
