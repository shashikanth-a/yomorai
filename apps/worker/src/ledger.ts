import { DurableObject } from 'cloudflare:workers';
import type { ScopeLimit } from '@yomorai/core';
import type { Env } from './env.ts';
import { sqlKv } from './kv.ts';
import { LedgerCore } from './ledger-core.ts';
import { probeHere, type ProbeReport } from './placement.ts';
import { probeDepsOf } from './placement-probe.ts';

/**
 * The budget ledger of one GitHub App installation (BUDGET-005). One object
 * per installation means one writer per shared budget: reservations of
 * concurrent reviews are applied one after another, and each is in durable
 * storage before its answer leaves the object. See `LedgerCore`.
 */
export class LedgerObject extends DurableObject<Env> {
  private built: LedgerCore | null = null;

  private get core(): LedgerCore {
    return (this.built ??= new LedgerCore(sqlKv(this.ctx.storage.sql)));
  }

  async reserve(input: { opId: string; reviewId: string; amountUsd: number; scopes: ScopeLimit[] }) {
    return this.core.reserve(input);
  }

  async settle(opId: string, actualUsd: number): Promise<void> {
    this.core.settle(opId, actualUsd);
  }

  async releaseAll(reviewId: string): Promise<void> {
    this.core.releaseAll(reviewId);
  }

  async closeReview(reviewId: string): Promise<void> {
    this.core.closeReview(reviewId);
  }

  async usage(scopes: string[]) {
    return this.core.usage(scopes);
  }

  /** DEPLOYOPS-013: where this object runs and its round trips to D1 and R2. Reads no ledger data. */
  async placementProbe(): Promise<ProbeReport> {
    return probeHere(probeDepsOf(this.env));
  }
}
