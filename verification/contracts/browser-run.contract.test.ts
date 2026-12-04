import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { browserRunProvider, classifyLaunchError, closeBrowserRunSession, openWithRetry } from '@yomorai/adapters-cloudflare';
import { request, scenario, type SampleServer } from '../e2e/sample.ts';

/**
 * The Browser Run adapter's session handling (BROWSER-011), against local Chromium standing in for the
 * remote service: what happens when a session is released between executions, when a launch fails,
 * and when the service answers a launch with 429.
 */

let server: Server;
let site: SampleServer;
beforeAll(async () => {
  server = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>ok</title><h1>ok</h1>'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  site = { url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port } as SampleServer;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const visit = () => request(site, 'preview', scenario('home', '/', [{ action: 'navigate', path: '/' }]));
const rateLimited = (retryAfter: string) => Object.assign(new Error('Unable to create new browser: code: 429: message: Too Many Requests'), { status: 429, headers: { 'retry-after': retryAfter } });

// These tests launch real browsers, one or two per test: the contract project's 5 s default is for in-process checks.
describe('Browser Run sessions', { timeout: 60_000 }, () => {
  it('[BROWSER-011] a browser released between two executions is not reused: the next execution launches a new one', async () => {
    const launched: Browser[] = [];
    const provider = browserRunProvider({ fetch: async () => undefined } as never, {
      launch: (async () => {
        const b = await chromium.launch({ headless: true });
        launched.push(b);
        return b;
      }) as never,
    });
    try {
      expect((await provider.execute(visit())).steps.completed).toBe(true);
      // The service releases the session (as when it rolls out a release).
      await launched[0]!.close();
      expect((await provider.execute(visit())).steps.completed).toBe(true);
      expect(launched).toHaveLength(2);
    } finally {
      await provider.close();
      await Promise.all(launched.map((b) => b.close().catch(() => {})));
    }
  });

  it('[BROWSER-011] a failed launch is not cached: the next execution tries again', async () => {
    let calls = 0;
    const opened: Browser[] = [];
    const provider = browserRunProvider({ fetch: async () => undefined } as never, {
      launch: (async () => {
        if (++calls === 1) throw new Error('Unable to create new browser: code: 401: message: Unauthorized');
        const b = await chromium.launch({ headless: true });
        opened.push(b);
        return b;
      }) as never,
      retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
    });
    try {
      await expect(provider.execute(visit())).rejects.toMatchObject({ code: 'browser_unavailable', retryable: true });
      expect((await provider.execute(visit())).steps.completed).toBe(true);
      expect(calls).toBe(2);
    } finally {
      await provider.close();
      await Promise.all(opened.map((b) => b.close().catch(() => {})));
    }
  });

  it('[BROWSER-011] a launch answered 429 with Retry-After: 2 is retried no sooner than 2 seconds later, at most the configured number of times, then fails as browser_unavailable, retryable', async () => {
    expect(classifyLaunchError(rateLimited('2'))).toEqual({ kind: 'rate_limited', retryAfterMs: 2000 });
    expect(classifyLaunchError(new Error('code: 429 Retry-After: 3'))).toEqual({ kind: 'rate_limited', retryAfterMs: 3000 });
    expect(classifyLaunchError(new Error('code: 503 service unavailable')).kind).toBe('transient');
    expect(classifyLaunchError(new Error('code: 401 Unauthorized')).kind).toBe('permanent');

    const waits: number[] = [];
    let attempts = 0;
    const recovered = await openWithRetry(
      async () => {
        if (++attempts < 3) throw rateLimited('2');
        return 'browser';
      },
      { attempts: 4, baseDelayMs: 100, maxDelayMs: 1000, random: () => 1, sleep: async (ms) => void waits.push(ms) },
    );
    expect(recovered).toBe('browser');
    expect(waits).toHaveLength(2);
    for (const ms of waits) expect(ms).toBeGreaterThanOrEqual(2000);

    waits.length = 0;
    attempts = 0;
    const failed = await openWithRetry(
      async () => {
        attempts++;
        throw rateLimited('2');
      },
      { attempts: 3, baseDelayMs: 100, maxDelayMs: 1000, random: () => 0.5, sleep: async (ms) => void waits.push(ms) },
    ).catch((e: unknown) => e);
    expect(attempts).toBe(3);
    expect(waits).toHaveLength(2);
    expect(failed).toMatchObject({ code: 'browser_unavailable', retryable: true });
  });

  it('[BROWSER-011, BROWSER-006, BROWSER-012, BROWSER-016] a warm session is reconnected for the next provider, which still gives every execution its own context; a session that disconnected is dropped', async () => {
    // Acquire starts a "session" (a local browser); connect attaches to it; closing a connected browser only disconnects.
    const sessions = new Map<string, Browser>();
    const contexts: number[] = [];
    let acquired = 0;
    const warm: string[] = [];
    const dropped: string[] = [];
    const connect = async (_binding: never, id: string) => {
      const b = sessions.get(id);
      if (!b || !b.isConnected()) throw new Error('session ' + id + ' is closed');
      // A view of the session whose close() only disconnects, as Browser Run's does.
      return new Proxy(b, { get: (t, p) => (p === 'close' ? async () => {} : p === 'once' ? () => t : Reflect.get(t, p, t)) });
    };
    const make = () =>
      browserRunProvider({ fetch: async () => undefined } as never, {
        launch: (async () => {
          throw new Error('launch is not used with sessions');
        }) as never,
        acquire: (async () => {
          const id = 's' + ++acquired;
          sessions.set(id, await chromium.launch({ headless: true }));
          return { sessionId: id };
        }) as never,
        connect: connect as never,
        sessions: { take: async () => warm.shift() ?? null, give: async (id) => void warm.push(id), drop: async (id) => void dropped.push(id), launchTurn: async () => (turns.push(Date.now()), 50) },
      });
    const turns: number[] = [];
    try {
      const first = make();
      await first.execute(visit());
      contexts.push(sessions.get('s1')!.contexts().length);
      await first.close();
      expect(warm).toEqual(['s1']);
      const second = make();
      await second.execute(visit());
      await second.execute(visit());
      contexts.push(sessions.get('s1')!.contexts().length);
      await second.close();
      // Reused, not acquired again; and no context outlived its execution.
      expect(acquired).toBe(1);
      expect(contexts).toEqual([0, 0]);
      // The service closes the session; the next provider drops it and acquires a new one.
      await sessions.get('s1')!.close();
      const third = make();
      expect((await third.execute(visit())).steps.completed).toBe(true);
      await third.close();
      expect(dropped).toEqual(['s1']);
      expect(acquired).toBe(2);
      // BROWSER-012: a launch turn was asked for before each new session, never for a reconnected one.
      expect(turns).toHaveLength(2);
    } finally {
      await Promise.all([...sessions.values()].map((b) => b.close().catch(() => {})));
    }
  });

  it('[BROWSER-018] closing a session ends the browser itself, where closing a connected browser only disconnects; a session already gone reports so', async () => {
    const session = await chromium.launch({ headless: true });
    let connects = 0;
    // As Browser Run's `connect`: a view of the session whose close() only disconnects.
    const connect = async (_binding: never, id: string) => {
      if (id !== 's1' || !session.isConnected()) throw new Error('session ' + id + ' is closed');
      connects++;
      return new Proxy(session, { get: (t, p) => (p === 'close' ? async () => {} : Reflect.get(t, p, t)) });
    };
    try {
      // Only disconnecting leaves the session open (it would idle until its keep-alive).
      await (await connect(undefined as never, 's1')).close();
      expect(session.isConnected()).toBe(true);
      expect(await closeBrowserRunSession({ fetch: async () => undefined } as never, connect as never, 's1')).toBe(true);
      await expect.poll(() => session.isConnected(), { timeout: 10_000 }).toBe(false);
      expect(await closeBrowserRunSession({ fetch: async () => undefined } as never, connect as never, 's1')).toBe(false);
      expect(connects).toBe(2);
    } finally {
      await session.close().catch(() => {});
    }
  });
});
