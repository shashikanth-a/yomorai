import type { MetadataStore } from '@yomorai/core';
import type { ApiHost, CoordinatorFacade } from './host.ts';

/**
 * DASH-011: what one API request asked of its dependencies, sent back as a `Server-Timing` header. Only
 * channel names, call counts and durations: nothing that names a repository, a user or a value.
 */
export type TimingChannel = 'store' | 'config' | 'coordinator' | 'ledger' | 'permission' | 'github' | 'host';

const ORDER: readonly TimingChannel[] = ['store', 'config', 'coordinator', 'ledger', 'permission', 'github', 'host'];

/** Host methods by the dependency they reach. A method not named here is not measured. */
const HOST_CHANNELS: Partial<Record<keyof ApiHost, TimingChannel>> = {
  loadConfig: 'config',
  saveConfig: 'config',
  ledgerUsage: 'ledger',
  installationId: 'host',
  permissionFor: 'permission',
  repositories: 'permission',
  pullRequest: 'github',
  repositoryInfo: 'github',
  integrations: 'host',
  exportTests: 'github',
  startReview: 'coordinator',
  reviewSources: 'store',
  humanAuth: 'host',
  profileKey: 'host',
};

export class ServerTiming {
  private readonly totals = new Map<TimingChannel, { calls: number; ms: number }>();

  record(channel: TimingChannel, ms: number): void {
    const t = this.totals.get(channel) ?? { calls: 0, ms: 0 };
    t.calls++;
    t.ms += ms;
    this.totals.set(channel, t);
  }

  calls(channel: TimingChannel): number {
    return this.totals.get(channel)?.calls ?? 0;
  }

  /** `store;desc="3 calls";dur=1.2, github;desc="0 calls";dur=0`: store and github always, the rest when used. */
  header(): string {
    return ORDER.filter((ch) => ch === 'store' || ch === 'github' || this.totals.has(ch))
      .map((ch) => {
        const t = this.totals.get(ch) ?? { calls: 0, ms: 0 };
        return ch + ';desc="' + t.calls + (t.calls === 1 ? ' call' : ' calls') + '";dur=' + (Math.round(t.ms * 10) / 10).toString();
      })
      .join(', ');
  }
}

const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Calls of `fn` on `target`, timed when they return a promise. */
function measured<A extends unknown[], R>(fn: (...args: A) => R, target: object, timing: ServerTiming, channel: TimingChannel): (...args: A) => R {
  return (...args: A): R => {
    const start = nowMs();
    const result = fn.apply(target, args);
    if (result instanceof Promise) {
      const done = () => timing.record(channel, nowMs() - start);
      result.then(done, done);
    }
    return result;
  };
}

/** Every method of `target`, measured on `channel`. Properties that are not functions pass through. */
function measuredObject<T extends object>(target: T, timing: ServerTiming, channel: TimingChannel): T {
  const cache = new Map<PropertyKey, unknown>();
  return new Proxy(target, {
    get(t, key) {
      const value: unknown = Reflect.get(t, key, t);
      if (typeof value !== 'function') return value;
      if (!cache.has(key)) cache.set(key, measured(value as (...args: unknown[]) => unknown, t, timing, channel));
      return cache.get(key);
    },
  });
}

/** The store and host one request uses, each call recorded in `timing`. */
export function measuredIo(host: ApiHost, timing: ServerTiming): { host: ApiHost; store: MetadataStore } {
  const store = measuredObject(host.store, timing, 'store');
  const cache = new Map<PropertyKey, unknown>();
  const measuredHost = new Proxy(host, {
    get(t, key) {
      if (key === 'store') return store;
      const value: unknown = Reflect.get(t, key, t);
      if (typeof value !== 'function') return value;
      if (!cache.has(key)) {
        if (key === 'coordinator') {
          cache.set(key, (repository: string): CoordinatorFacade => measuredObject(t.coordinator(repository), timing, 'coordinator'));
        } else {
          const channel = HOST_CHANNELS[key as keyof ApiHost];
          cache.set(key, channel ? measured(value as (...args: unknown[]) => unknown, t, timing, channel) : (value as (...args: unknown[]) => unknown).bind(t));
        }
      }
      return cache.get(key);
    },
  });
  return { host: measuredHost, store };
}
