import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { browserRunProvider, closeBrowserRunSession } from '@yomorai/adapters-cloudflare';
import { memoryKv } from '../../apps/worker/src/kv.ts';
import { BrowserSlots } from '../../apps/worker/src/browser-slots.ts';
import { BROWSER_KEEP_ALIVE_MS, closeReviewSessions } from '../../apps/worker/src/browser-sessions.ts';
import { request, scenario, type SampleServer } from './sample.ts';

/**
 * BROWSER-016: a wave fanned out one scenario per browser starts its browsers staggered under the launch
 * rate, through the Browser Run adapter (local Chromium standing in for the service), and every execution
 * still gets a context of its own. BROWSER-018, BROWSER-019: the sessions are reused by the review's next wave,
 * acquired with the safety keep-alive, and closed (the browsers themselves) when the review's browser work ends.
 */

let server: Server;
let site: SampleServer;
beforeAll(async () => {
  server = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>ok</title><h1>ok</h1>'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  site = { url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port } as SampleServer;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('wide fan-out on Browser Run', () => {
  it('[BROWSER-016, BROWSER-006, BROWSER-018, BROWSER-019] six batches launch six browsers at least the interval apart, each execution in a fresh context; the sessions are kept warm for the review and closed when its browser work ends', async () => {
    const INTERVAL = 150;
    const slots = new BrowserSlots(memoryKv(new Map()), { limit: 6, leaseMs: 60_000, keepAliveMs: BROWSER_KEEP_ALIVE_MS, launchIntervalMs: INTERVAL });
    const sessions = new Map<string, Browser>();
    const acquiredAt: number[] = [];
    const keepAlive: unknown[] = [];
    let n = 0;
    // As Browser Run's `connect`: a view of the session whose close() only disconnects.
    const connect = async (_b: never, id: string) => {
      const b = sessions.get(id);
      if (!b || !b.isConnected()) throw new Error('session ' + id + ' is closed');
      return new Proxy(b, { get: (t, p) => (p === 'close' ? async () => {} : p === 'once' ? () => t : Reflect.get(t, p, t)) });
    };
    const provider = () =>
      browserRunProvider({ fetch: async () => undefined } as never, {
        launch: (async () => {
          throw new Error('not used with sessions');
        }) as never,
        acquire: (async (_b: never, options: unknown) => {
          acquiredAt.push(Date.now());
          keepAlive.push(options);
          const id = 's' + ++n;
          sessions.set(id, await chromium.launch({ headless: true }));
          return { sessionId: id };
        }) as never,
        connect: connect as never,
        sessions: {
          take: async () => slots.takeSession('rev-1', Date.now()),
          give: async (id, usage) => slots.giveSession(id, usage.busyMs, Date.now()),
          drop: async (id, usage) => slots.dropSession(id, usage.busyMs, Date.now()),
          launchTurn: async () => slots.reserveLaunch(Date.now()),
          opened: async (id) => slots.registerSession(id, 'rev-1', null, Date.now()),
        },
        keepAliveMs: BROWSER_KEEP_ALIVE_MS,
      });
    try {
      const batches = Array.from({ length: 6 }, provider);
      const results = await Promise.all(batches.map((p, i) => p.execute(request(site, 'preview', scenario('s' + i, '/', [{ action: 'navigate', path: '/' }])))));
      expect(results.every((r) => r.steps.completed)).toBe(true);
      // Staggered: the i-th new browser starts no earlier than i intervals after the first (small timer slack allowed),
      // so the launch rate never exceeds one per interval.
      const sorted = [...acquiredAt].sort((a, b) => a - b);
      for (let i = 1; i < sorted.length; i++) expect(sorted[i]! - sorted[0]!).toBeGreaterThanOrEqual(i * INTERVAL - 15);
      // No execution left a context behind in its browser.
      for (const b of sessions.values()) expect(b.contexts()).toHaveLength(0);
      await Promise.all(batches.map((p) => p.close()));
      // Kept warm for the review's next wave (BROWSER-018): a new batch reconnects instead of launching.
      expect(slots.freeSessions()).toBe(6);
      const next = provider();
      expect((await next.execute(request(site, 'preview', scenario('again', '/', [{ action: 'navigate', path: '/' }])))).steps.completed).toBe(true);
      await next.close();
      expect(acquiredAt).toHaveLength(6);
      expect(keepAlive).toEqual(Array.from({ length: 6 }, () => ({ keep_alive: BROWSER_KEEP_ALIVE_MS })));
      // Another review of the repository is not offered them.
      expect(slots.takeSession('rev-2', Date.now())).toBeNull();
      // The review's browser work ends: every session it acquired is closed, the browser itself, not only the connection.
      const closed = await closeReviewSessions(
        {
          drain: async (id) => slots.drainSessions(id),
          forget: async (ids) => slots.forgetSessions(ids),
          close: (id) => closeBrowserRunSession({ fetch: async () => undefined } as never, connect as never, id),
          store: { appendSpend: async () => [], listSpend: async () => [] },
          settle: async () => {},
          now: () => Date.now(),
          keepAliveMs: BROWSER_KEEP_ALIVE_MS,
        },
        'rev-1',
      );
      expect(closed.closed).toBe(6);
      for (const b of sessions.values()) await expect.poll(() => b.isConnected(), { timeout: 10_000 }).toBe(false);
      expect(slots.freeSessions()).toBe(0);
    } finally {
      await Promise.all([...sessions.values()].map((b) => b.close().catch(() => {})));
    }
  }, 90_000);
});
