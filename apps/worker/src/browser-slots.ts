import type { SyncKv } from './kv.ts';

/**
 * Remote browsers of one repository (BROWSER-012), held by the repository's own agent: no global
 * singleton, one coordinator per repository. Every change is written to the agent's storage in the same
 * synchronous turn, so concurrent reviews of the repository are served one call at a time.
 *
 *   slots     at most `limit` browsers open for the repository at once. A holder that finds none free
 *             gets a place in line and asks again; places are served strictly in order, so waiting
 *             reviews proceed in the order they asked. A lease that is not renewed expires, so a step
 *             that died does not hold its slot for ever.
 *   sessions  the Browser Run sessions each review acquired (BROWSER-018). A session belongs to the review
 *             that acquired it and is reused only by that review: taken for exclusive use, given back when
 *             its holder is done, the most recently freed first. One that failed is dropped and never
 *             offered again; one idle for longer than its keep-alive has been closed by the service. When
 *             the review's browser work ends its sessions are drained: handed out once, to be closed and
 *             metered as billed (BUDGET-011), then forgotten.
 *
 * Storage layout (JSON): `slot:<holder>` lease, `wait:<seq>` place in line, `sess:<id>` session record.
 */

export interface SlotOptions {
  /** Browsers the repository may hold at once; never above the account's documented concurrency. */
  limit: number;
  /** A lease not renewed for this long is given up (longer than the longest step, 30 minutes). */
  leaseMs: number;
  /** Keep-alive of a session: idle longer than this, the service has closed it (BROWSER-019). */
  keepAliveMs: number;
  /**
   * BROWSER-012: least time between two new browser launches of the repository, so that a wide fan-out
   * starts its browsers staggered, under the account's launch rate (3 new browsers per second on Workers
   * Paid). Default 400 ms.
   */
  launchIntervalMs?: number;
}

export type SlotAnswer = { granted: true } | { granted: false; position: number };

/** What the ledger needs to meter a session as Browser Run bills it (BUDGET-011), fixed when it is acquired. */
export interface SessionMeter {
  /** The operation whose reservation covers the session's time beyond its executions. */
  opId: string;
  repository: string;
  installationId: string;
  priceTableVersion: string;
  browserHourMicros: number;
}

/** A session of a review (BROWSER-018). Times are milliseconds since the epoch. */
export interface SessionRecord {
  reviewId: string;
  acquiredAt: number;
  /** When it was last given back; null while a holder has it. */
  freeAt: number | null;
  /** Time the session had at least one execution running, as its executions reported it. */
  busyMs: number;
  /** When it is known to have ended (failed, disconnected, or idle past its keep-alive); null while it may be open. */
  endedAt: number | null;
  /** Handed out to be closed; never offered again. */
  draining: boolean;
  /** Null when no reservation was made for it (a host without a budget): it is closed but not metered. */
  meter: SessionMeter | null;
}

export type DrainedSession = SessionRecord & { sessionId: string };

interface Lease {
  holder: string;
  at: number;
}
interface Place {
  holder: string;
  at: number;
  seq: number;
}

const SLOT = 'slot:';
const WAIT = 'wait:';
const SESSION = 'sess:';
/** Free sessions as releases before BROWSER-018 kept them, owned by no review: forgotten (their keep-alive closes them). */
const LEGACY_SESSION = 'session:';
/** Records of sessions whose review never drained them (a Workflow that vanished) are forgotten after this long. */
const RECORD_HORIZON_MS = 24 * 60 * 60_000;
const SEQ = 'wait-seq';
const NEXT_LAUNCH = 'launch-next';

export class BrowserSlots {
  constructor(
    private readonly kv: SyncKv,
    private readonly opts: SlotOptions,
  ) {
    if (!Number.isInteger(opts.limit) || opts.limit < 1) throw new RangeError('the browser limit must be at least 1');
  }

  private leases(now: number): Lease[] {
    const live: Lease[] = [];
    for (const [key, value] of this.kv.list(SLOT)) {
      const lease = JSON.parse(value) as Lease;
      if (now - lease.at > this.opts.leaseMs) this.kv.delete(key);
      else live.push(lease);
    }
    return live;
  }

  private line(now: number): Place[] {
    const places: Place[] = [];
    for (const [key, value] of this.kv.list(WAIT)) {
      const place = JSON.parse(value) as Place;
      // A holder that stopped asking has gone away; its place is given up after a lease period.
      if (now - place.at > this.opts.leaseMs) this.kv.delete(key);
      else places.push(place);
    }
    return places.sort((a, b) => a.seq - b.seq);
  }

  /** Ask for a browser slot; ask again while the answer is `granted: false`. Asking again keeps one's place. */
  acquire(holder: string, now: number): SlotAnswer {
    if (this.kv.get(SLOT + holder)) {
      this.kv.put(SLOT + holder, JSON.stringify({ holder, at: now }));
      return { granted: true };
    }
    const held = this.leases(now).length;
    const line = this.line(now);
    let mine = line.find((p) => p.holder === holder);
    if (!mine) {
      const seq = Number(this.kv.get(SEQ) ?? '0') + 1;
      this.kv.put(SEQ, String(seq));
      mine = { holder, at: now, seq };
      line.push(mine);
    }
    const position = line.findIndex((p) => p.holder === holder);
    // Strict order: only the head of the line may take a free slot.
    if (held < this.opts.limit && position === 0) {
      this.kv.delete(WAIT + String(mine.seq).padStart(12, '0'));
      this.kv.put(SLOT + holder, JSON.stringify({ holder, at: now }));
      return { granted: true };
    }
    this.kv.put(WAIT + String(mine.seq).padStart(12, '0'), JSON.stringify({ ...mine, at: now }));
    return { granted: false, position: position + 1 };
  }

  /**
   * BROWSER-012: a turn to launch a new browser. Returns how long to wait before launching; turns are
   * handed out at least `launchIntervalMs` apart, in the order they are asked for.
   */
  reserveLaunch(now: number): number {
    const interval = this.opts.launchIntervalMs ?? 400;
    const next = Math.max(now, Number(this.kv.get(NEXT_LAUNCH) ?? '0'));
    this.kv.put(NEXT_LAUNCH, String(next + interval));
    return next - now;
  }

  release(holder: string): void {
    this.kv.delete(SLOT + holder);
    for (const [key, value] of this.kv.list(WAIT)) if ((JSON.parse(value) as Place).holder === holder) this.kv.delete(key);
  }

  inUse(now: number): number {
    return this.leases(now).length;
  }

  private record(sessionId: string): SessionRecord | null {
    const raw = this.kv.get(SESSION + sessionId);
    return raw ? (JSON.parse(raw) as SessionRecord) : null;
  }

  private write(sessionId: string, record: SessionRecord): void {
    this.kv.put(SESSION + sessionId, JSON.stringify(record));
  }

  /** BROWSER-018: a session a review has just acquired; its holder has it. */
  registerSession(sessionId: string, reviewId: string, meter: SessionMeter | null, now: number): void {
    for (const [key] of this.kv.list(LEGACY_SESSION)) this.kv.delete(key);
    for (const [key, value] of this.kv.list(SESSION)) {
      const r = JSON.parse(value) as SessionRecord;
      if (now - Math.max(r.acquiredAt, r.freeAt ?? 0, r.endedAt ?? 0) > RECORD_HORIZON_MS) this.kv.delete(key);
    }
    this.write(sessionId, { reviewId, acquiredAt: now, freeAt: null, busyMs: 0, endedAt: null, draining: false, meter });
  }

  /**
   * A free session of this review, taken for exclusive use; null when there is none (BROWSER-018). The most
   * recently freed is taken first, so the fewest sessions stay warm. A session idle for longer than 80% of its
   * keep-alive is not offered (it may close while being connected); one idle past its keep-alive is recorded as
   * ended then, when the service closed it.
   */
  takeSession(reviewId: string, now: number): string | null {
    let best: { id: string; record: SessionRecord } | null = null;
    for (const [key, value] of this.kv.list(SESSION)) {
      const record = JSON.parse(value) as SessionRecord;
      if (record.reviewId !== reviewId || record.draining || record.endedAt !== null || record.freeAt === null) continue;
      const id = key.slice(SESSION.length);
      if (now - record.freeAt >= this.opts.keepAliveMs) {
        this.write(id, { ...record, endedAt: record.freeAt + this.opts.keepAliveMs });
        continue;
      }
      if (now - record.freeAt >= this.opts.keepAliveMs * 0.8) continue;
      if (!best || record.freeAt > best.record.freeAt!) best = { id, record };
    }
    if (!best) return null;
    this.write(best.id, { ...best.record, freeAt: null });
    return best.id;
  }

  /** The holder is done with the session: it is free for the review's next holder. */
  giveSession(sessionId: string, busyMs: number, now: number): void {
    const record = this.record(sessionId);
    if (!record) return;
    // A session drained while its holder still had it (a holder that outlived its step) is not offered again.
    this.write(sessionId, { ...record, busyMs: record.busyMs + Math.max(0, busyMs), freeAt: now });
  }

  /** The session failed or disconnected: it ended now and is never offered again. */
  dropSession(sessionId: string, busyMs: number, now: number): void {
    const record = this.record(sessionId);
    if (!record) return;
    this.write(sessionId, { ...record, busyMs: record.busyMs + Math.max(0, busyMs), endedAt: record.endedAt ?? now });
  }

  /**
   * BROWSER-018: the review's browser work has ended. Every session it acquired is handed out once more, to be
   * closed and metered; none is offered again. A session still marked as held belongs to a holder that is
   * gone (the review's steps are done) and is closed as well. Asking again returns the same sessions until
   * they are forgotten, so a retried step closes and meters what an interrupted one did not.
   */
  drainSessions(reviewId: string): DrainedSession[] {
    const drained: DrainedSession[] = [];
    for (const [key, value] of this.kv.list(SESSION)) {
      const record = JSON.parse(value) as SessionRecord;
      if (record.reviewId !== reviewId) continue;
      if (!record.draining) this.kv.put(key, JSON.stringify({ ...record, draining: true }));
      drained.push({ ...record, draining: true, sessionId: key.slice(SESSION.length) });
    }
    return drained;
  }

  /** Closed and metered: the records are no longer needed. */
  forgetSessions(sessionIds: string[]): void {
    for (const id of sessionIds) this.kv.delete(SESSION + id);
  }

  /** Sessions free for reuse, of every review. */
  freeSessions(): number {
    return this.kv.list(SESSION).filter(([, value]) => {
      const r = JSON.parse(value) as SessionRecord;
      return r.freeAt !== null && r.endedAt === null && !r.draining;
    }).length;
  }
}

/** Measured on Workers Paid (2026-12-01): 12 lets a typical review's 12 interaction scenarios run at once (BROWSER-016). */
export const DEFAULT_BROWSERS_PER_REPOSITORY = 12;

/** BROWSER-012: the per-repository browser limit, clamped to the account's documented concurrency (Free plan: 3). */
export function browserLimitOf(env: { BROWSERS_PER_REPOSITORY?: string; BROWSER_ACCOUNT_LIMIT?: string }): number {
  const account = positive(env.BROWSER_ACCOUNT_LIMIT) ?? 3;
  return Math.min(positive(env.BROWSERS_PER_REPOSITORY) ?? DEFAULT_BROWSERS_PER_REPOSITORY, account);
}

/** BROWSER-012: least time between two new browser launches of one repository (`BROWSER_LAUNCH_INTERVAL_MS`). */
export function launchIntervalOf(env: { BROWSER_LAUNCH_INTERVAL_MS?: string }): number {
  return Math.min(positive(env.BROWSER_LAUNCH_INTERVAL_MS) ?? 400, 10_000);
}

export function contextsPerBrowserOf(env: { CONTEXTS_PER_BROWSER?: string }): number {
  return Math.min(positive(env.CONTEXTS_PER_BROWSER) ?? 4, 8);
}

const positive = (v: string | undefined): number | null => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 ? n : null;
};
