import { meterMicros, PRICE_TABLE, type MetadataStore } from '@yomorai/core';
import type { SpendEntryInput } from '@yomorai/schemas';
import type { DrainedSession, SessionTicket } from './browser-slots.ts';

/**
 * BROWSER-018, BUDGET-011: the end of a review's browser work. Every Browser Run session the review acquired
 * is closed (the browser itself, not only the connection), and its time is metered as Browser Run bills it:
 * from acquisition to close, idle keep-alive included.
 *
 * The executions already metered the time the session was busy (`browser_seconds`, BUDGET-006); this adds,
 * per session, an entry for the rest of its wall time (`browser_session_idle`), so that a review's browser
 * entries add up to the session time on the invoice.
 *
 * https://developers.cloudflare.com/browser-run/pricing/
 */

/**
 * BROWSER-019: keep-alive of a Browser Run session, the time it stays open with no connection. It is only a
 * safety net: the review closes its sessions when its browser work ends, so this bounds what a crashed step
 * or Worker leaves open. Measured on the deployment (60 reviews, 2026-11-30 to 2026-12-03), a session freed
 * by one batch step was taken by the next at most 19 s later (median 3 s); a warm session is reused within
 * 80% of this (48 s), so every measured reuse still finds its session. It is also Browser Run's default.
 */
export const BROWSER_KEEP_ALIVE_MS = 60_000;

/**
 * BUDGET-012: the session time beyond its executions reserved for each new session: its keep-alive, plus the
 * longest measured browser-work span of a review (143 s), rounded up. An overrun is recorded as spent.
 */
export const SESSION_RESERVE_MS = 4 * 60_000;

export interface SessionCloseDeps {
  /** The review's sessions, handed out once to be closed (`BrowserSlots.drainSessions`). */
  drain(reviewId: string): Promise<DrainedSession[]>;
  forget(sessionIds: string[]): Promise<void>;
  /** End the session; false when it could not be reached (it had already ended). */
  close(sessionId: string): Promise<boolean>;
  store: Pick<MetadataStore, 'appendSpend'>;
  /** The ledger of the session's installation. */
  settle(installationId: string, opId: string, usd: number): Promise<unknown>;
  now(): number;
  keepAliveMs: number;
}

export interface ClosedSessions {
  closed: number;
  /** Session wall time, acquisition to close, over every session. */
  wallMs: number;
  /** The part of it not metered by executions. */
  idleMs: number;
}

/**
 * When a session ended, given whether closing it reached it. A session not known to have ended is closed first;
 * closed then, it ended now. Already gone, it was closed by the service once idle for its keep-alive after its
 * last use: when it was dropped (failed or disconnected) or given back. A session last marked as held belongs to a
 * holder that died; it was last used no later than now.
 */
export function sessionEnd(s: DrainedSession, reached: boolean, now: number, keepAliveMs: number): number {
  if (s.endedAt !== null) return s.endedAt;
  if (reached) return now;
  const lastUse = s.droppedAt ?? s.freeAt;
  return lastUse === null || lastUse === undefined ? now : Math.min(now, lastUse + keepAliveMs);
}

export async function closeReviewSessions(deps: SessionCloseDeps, reviewId: string): Promise<ClosedSessions> {
  return closeSessions(deps, await deps.drain(reviewId));
}

/**
 * Close drained sessions (of one review, or what `BrowserSlots.sweep` found), meter each as billed and settle its
 * reservation, then forget them. Every session not known to have ended is closed, a dropped one included: closing a
 * session that is gone is a no-op. Safe to run again, and beside another closer of the same sessions: each
 * session's entry is appended once (`oncePerOp`) and its reservation settled with that entry.
 */
export async function closeSessions(deps: SessionCloseDeps, sessions: DrainedSession[]): Promise<ClosedSessions> {
  const out: ClosedSessions = { closed: 0, wallMs: 0, idleMs: 0 };
  // Closed together: each close is one connection, and the sessions are independent.
  const ended = await Promise.all(
    sessions.map(async (s) => {
      const reached = s.endedAt === null ? await deps.close(s.sessionId).catch(() => false) : false;
      return { s, reached, end: sessionEnd(s, reached, deps.now(), deps.keepAliveMs) };
    }),
  );
  for (const { s, reached, end } of ended) {
    if (reached) out.closed++;
    const wallMs = Math.max(0, Math.round(end - s.acquiredAt));
    const idleMs = Math.max(0, wallMs - Math.round(s.busyMs));
    out.wallMs += wallMs;
    out.idleMs += idleMs;
    if (s.meter) await meterSession(deps, s, wallMs, idleMs);
  }
  await deps.forget(sessions.map((s) => s.sessionId));
  return out;
}

/** BUDGET-012: reservations whose session was never acquired (`BrowserSlots.sweep`) are settled at nothing. */
export async function settleUnusedTickets(deps: Pick<SessionCloseDeps, 'settle'>, tickets: SessionTicket[]): Promise<void> {
  for (const t of tickets) await deps.settle(t.meter.installationId, t.meter.opId, 0);
}

/**
 * The session's entry, once, then the settlement of its reservation with exactly the entry recorded (BUDGET-006):
 * a retried or concurrent close finds the entry in the ledger (appended once per operation, in one transaction)
 * and settles with it, which is idempotent.
 */
async function meterSession(deps: SessionCloseDeps, s: DrainedSession, wallMs: number, idleMs: number): Promise<void> {
  const meter = s.meter!;
  const opId = meter.opId;
  const costMicros = meterMicros({ ...PRICE_TABLE, browserHourMicros: meter.browserHourMicros }, 'browser', idleMs);
  const entry: SpendEntryInput = {
    reviewId: s.reviewId,
    repository: meter.repository,
    installationId: meter.installationId,
    opId,
    category: 'browser',
    stage: null,
    purpose: 'browser_session_idle',
    provider: 'cloudflare-browser-run',
    model: null,
    effort: null,
    tokens: null,
    quantity: { unit: 'ms', amount: idleMs },
    // The session's wall time, acquisition to close, of which `quantity` is the part no execution metered.
    latencyMs: wallMs,
    status: 'ok',
    cached: false,
    costMicros,
    priceTableVersion: meter.priceTableVersion,
    profile: null,
  };
  const recorded = await deps.store.appendSpend([entry], { oncePerOp: true });
  const micros = recorded.reduce((n, e) => n + e.costMicros, 0);
  await deps.settle(meter.installationId, opId, micros / 1_000_000);
}
