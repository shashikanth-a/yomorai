import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PRICE_TABLE } from '@yomorai/core';
import type { SpendEntry, SpendEntryInput } from '@yomorai/schemas';
import { BROWSER_KEEP_ALIVE_MS, closeReviewSessions, closeSessions, settleUnusedTickets, type SessionCloseDeps } from '../../apps/worker/src/browser-sessions.ts';
import { BrowserSlots } from '../../apps/worker/src/browser-slots.ts';
import { memoryKv } from '../../apps/worker/src/kv.ts';

/**
 * Conformance of the repository's session records, closing and metering to formal/budget/Sessions.tla. Generated
 * sequences of the model's actions drive the real `BrowserSlots` and `closeSessions`; after every action the
 * model's invariants are checked on the implementation's state, and at the end (every review ended, the sweep run)
 * its liveness property.
 *
 *   Reserve(r,s)  holdTicket (the reservation is made in the ledger)     Acquire(s)  registerSession under the ticket
 *   Give, Take, Drop                                                      Expire(s)   the service closes an idle session
 *   End(r)        "ended": endReview and a closer (the agent); "terminated": nothing
 *   Drain/Close/Append/Settle/Forget  one or two concurrent closers, which may crash before forgetting
 *   Sweep, SweepTicket  sweep past the stale horizon                      Crash       a fresh view of the agent's storage
 */

type Action =
  | { type: 'reserve'; review: number }
  | { type: 'acquire'; ticket: number }
  | { type: 'give' | 'drop' | 'expire'; session: number }
  | { type: 'take'; review: number }
  | { type: 'end'; review: number; terminated: boolean }
  | { type: 'close'; review: number; closers: 1 | 2; crash: boolean }
  | { type: 'sweep' }
  | { type: 'evict' };

const REVIEWS = ['r1', 'r2'];
const STALE_MS = 35 * 60_000;
const n = fc.integer({ min: 0, max: 3 });
const review = fc.integer({ min: 0, max: REVIEWS.length - 1 });
const action: fc.Arbitrary<Action> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ type: fc.constant('reserve' as const), review }) },
  { weight: 3, arbitrary: fc.record({ type: fc.constant('acquire' as const), ticket: n }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constantFrom('give' as const, 'drop' as const, 'expire' as const), session: n }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('take' as const), review }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant('end' as const), review, terminated: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('close' as const), review, closers: fc.constantFrom(1 as const, 2 as const), crash: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ type: 'sweep' as const }) },
  { weight: 1, arbitrary: fc.constant({ type: 'evict' as const }) },
);

interface Defects {
  /** The ledger checks for an entry, then appends, in two steps (the defect BugAppend plants). */
  checkThenAppend?: boolean;
  /** A dropped session is recorded as ended, so no closer closes it (the defect BugDrop plants). */
  dropEnds?: boolean;
}

async function run(actions: Action[], defects: Defects = {}): Promise<void> {
  let now = 1_000_000;
  const kv = memoryKv(new Map());
  const view = () => {
    const v = new BrowserSlots(kv, { limit: 12, leaseMs: STALE_MS, keepAliveMs: BROWSER_KEEP_ALIVE_MS });
    if (defects.dropEnds)
      v.dropSession = (id, _busy, at) => {
        const raw = kv.get('sess:' + id);
        if (raw) kv.put('sess:' + id, JSON.stringify({ ...JSON.parse(raw), endedAt: at }));
      };
    return v;
  };
  let slots = view();
  const open = new Set<string>();
  const entries: SpendEntry[] = [];
  const reservations = new Map<string, { state: 'open' | 'settled'; usd: number }>();
  const tickets: { opId: string; review: string }[] = [];
  const acquired = new Map<string, { review: string; opId: string }>();
  const held = new Set<string>();
  /** When each session nobody holds was last let go: the service closes it a keep-alive later (BROWSER-019). */
  const letGo = new Map<string, number>();
  const ended = new Set<string>();
  let seq = 0;
  const deps: SessionCloseDeps = {
    drain: async (id) => slots.drainSessions(id, now),
    forget: async (ids) => slots.forgetSessions(ids),
    close: async (id) => open.delete(id),
    store: {
      appendSpend: async (input: SpendEntryInput[], opts?: { oncePerOp?: boolean }) => {
        const find = () => entries.filter((e) => e.opId === input[0]!.opId);
        if (defects.checkThenAppend) {
          const seen = find();
          // Another closer runs between the check and the append.
          await Promise.resolve();
          await Promise.resolve();
          if (seen.length > 0) return seen;
        } else if (opts?.oncePerOp && find().length > 0) return find();
        const added = input.map((e) => ({ ...e, seq: ++seq, id: 'sp' + seq, at: new Date(now).toISOString(), prevHash: '', hash: '' }) as SpendEntry);
        entries.push(...added);
        return added;
      },
    },
    settle: async (_installation, opId, usd) => {
      const r = reservations.get(opId);
      if (r && r.state === 'open') reservations.set(opId, { state: 'settled', usd });
    },
    now: () => now,
    keepAliveMs: BROWSER_KEEP_ALIVE_MS,
  };
  const crashing = (crash: boolean): SessionCloseDeps =>
    crash
      ? {
          ...deps,
          forget: async () => {
            throw new Error('the closer crashed');
          },
        }
      : deps;
  const recorded = () => new Set(kv.list('sess:').map(([key]) => key.slice('sess:'.length)));

  const invariants = () => {
    const byOp = new Map<string, SpendEntry[]>();
    for (const e of entries) byOp.set(e.opId, [...(byOp.get(e.opId) ?? []), e]);
    // NoDoubleMetering
    for (const [op, list] of byOp) expect(list.length, 'NoDoubleMetering ' + op).toBe(1);
    // SettledWithEntry
    for (const [id, a] of acquired) {
      const r = reservations.get(a.opId)!;
      if (r.state === 'settled') expect(r.usd, 'SettledWithEntry ' + id).toBe(byOp.get(a.opId)![0]!.costMicros / 1_000_000);
    }
    // NoUnsettledAfterClose, ForgottenNotOpen
    const records = recorded();
    for (const [id, a] of acquired) {
      if (records.has(id)) continue;
      expect(reservations.get(a.opId)!.state, 'NoUnsettledAfterClose ' + id).toBe('settled');
      expect(open.has(id), 'ForgottenNotOpen ' + id).toBe(false);
    }
  };

  const expireIdle = () => {
    for (const [id, at] of letGo) if (!held.has(id) && now - at >= BROWSER_KEEP_ALIVE_MS) open.delete(id);
  };

  for (const a of actions) {
    now += 7_000;
    expireIdle();
    if (a.type === 'reserve') {
      const r = REVIEWS[a.review]!;
      if (ended.has(r)) continue;
      const opId = r + ':browser-session:' + tickets.length;
      reservations.set(opId, { state: 'open', usd: 0 });
      slots.holdTicket(r, { opId, repository: 'acme/shop', installationId: '42', priceTableVersion: PRICE_TABLE.version, browserHourMicros: PRICE_TABLE.browserHourMicros }, now);
      tickets.push({ opId, review: r });
    } else if (a.type === 'acquire') {
      const t = tickets[a.ticket];
      if (!t || [...acquired.values()].some((x) => x.opId === t.opId) || reservations.get(t.opId)!.state !== 'open') continue;
      const id = 's-' + t.opId;
      open.add(id);
      acquired.set(id, { review: t.review, opId: t.opId });
      held.add(id);
      // MeteredUnderReservation: registered under its ticket, whatever view of the storage registers it.
      slots.registerSession(id, t.review, t.opId, now);
      expect(JSON.parse(kv.get('sess:' + id)!).meter?.opId, 'MeteredUnderReservation').toBe(t.opId);
    } else if (a.type === 'give' || a.type === 'drop') {
      const id = [...held][a.session];
      if (!id) continue;
      held.delete(id);
      letGo.set(id, now);
      if (a.type === 'give') slots.giveSession(id, 1000, now);
      else slots.dropSession(id, 1000, now);
    } else if (a.type === 'expire') {
      const id = [...acquired.keys()].filter((s) => !held.has(s))[a.session];
      if (id) open.delete(id);
    } else if (a.type === 'take') {
      const r = REVIEWS[a.review]!;
      const id = slots.takeSession(r, now);
      if (id) {
        const record = JSON.parse(kv.get('sess:' + id)!);
        // NoReuseAcrossReviews, NoOfferAfterDrain
        expect(acquired.get(id)!.review, 'NoReuseAcrossReviews').toBe(r);
        expect(record.draining, 'NoOfferAfterDrain').toBe(false);
        held.add(id);
        letGo.delete(id);
      }
    } else if (a.type === 'end') {
      const r = REVIEWS[a.review]!;
      if (ended.has(r)) continue;
      ended.add(r);
      if (!a.terminated) await closeSessions(deps, slots.endReview(r, now));
    } else if (a.type === 'close') {
      const r = REVIEWS[a.review]!;
      const closers = Array.from({ length: a.closers }, (_, i) => closeReviewSessions(crashing(a.crash && i === 0), r).catch(() => null));
      await Promise.all(closers);
    } else if (a.type === 'sweep') {
      now += STALE_MS + 1;
      expireIdle();
      const swept = slots.sweep(now);
      await closeSessions(deps, swept.sessions);
      await settleUnusedTickets(deps, swept.tickets);
    } else if (a.type === 'evict') {
      slots = view();
    }
    invariants();
  }

  // Liveness (EveryAcquiredClosedAndMetered): every review ends; what no closer came back for is swept.
  for (const r of REVIEWS) if (!ended.has(r)) await closeSessions(deps, slots.endReview(r, now));
  now += STALE_MS + 1;
  expireIdle();
  const swept = slots.sweep(now);
  await closeSessions(deps, swept.sessions);
  await settleUnusedTickets(deps, swept.tickets);
  invariants();
  expect(open.size, 'every acquired session is closed').toBe(0);
  for (const [op, r] of reservations) expect(r.state, 'settled: ' + op).toBe('settled');
  for (const a of acquired.values())
    expect(
      entries.filter((e) => e.opId === a.opId),
      'metered: ' + a.opId,
    ).toHaveLength(1);
}

describe('browser session model conformance', () => {
  it('[BROWSER-018, BUDGET-011, BUDGET-012, VERIFY-004] session records, closers and metering follow Sessions.tla', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(action, { maxLength: 40, size: 'max' }), (actions) => run(actions)),
      { numRuns: 1500 },
    );
  });

  it('[BUDGET-012, VERIFY-004] detects a ledger that checks for the entry and appends in two steps (BugAppend)', async () => {
    const out = await fc.check(
      fc.asyncProperty(fc.array(action, { maxLength: 40, size: 'max' }), (actions) => run(actions, { checkThenAppend: true })),
      { numRuns: 1500 },
    );
    expect(out.failed).toBe(true);
  });

  it('[BROWSER-018, VERIFY-004] detects closers that take a dropped session as ended and never close it (BugDrop)', async () => {
    const out = await fc.check(
      fc.asyncProperty(fc.array(action, { maxLength: 40, size: 'max' }), (actions) => run(actions, { dropEnds: true })),
      { numRuns: 1500 },
    );
    expect(out.failed).toBe(true);
  });
});
