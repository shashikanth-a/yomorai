import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Permission } from '@yomorai/schemas';
import { basePolicy, finishStages, harness, sha, type Harness } from '../../packages/core/src/testing.ts';
import { approvalInit, approvalInvariants, approvalStep, POLICY_APPROVER, type ApprovalAction, type ApprovalConstants, type ApprovalPerm, type ApprovalState, type HeadDelivery } from './models.ts';

/**
 * Conformance of the coordinator to formal/approval/Approval.tla.
 *
 * Mapping from model actions to the implementation:
 *   Init          an `opened` delivery of head 1
 *   Push          a `synchronize` delivery carrying the next head SHA
 *                 Both carry whether the head is a fork, the author's live
 *                 permission and the sender's (pusher's) live permission
 *                 (AUTHZ-009): ok = write, low = read, unreadable = null.
 *                 The sender is another user (u3), so the two reads are
 *                 independent. An approval by policy is the model's
 *                 PolicyApprover.
 *   Approve(u,s)  Coordinator.approve with u's live permission
 *   Revoke        Coordinator.revoke on the current review (model: queued only)
 *   Start         Coordinator.startExecution
 *   Finish        all stages, authorizePublication, complete
 * An action the model does not enable must be refused by the implementation
 * and must leave the abstract state unchanged.
 */

const K: ApprovalConstants = { maxSha: 6, maintainers: ['u1', 'u2'], author: 'u1', selfApprove: false, autoApprove: true };
const K_OFF: ApprovalConstants = { ...K, autoApprove: false };
const PERMISSION: Record<ApprovalPerm, Permission | null> = { ok: 'write', low: 'read', unreadable: null };
const USERS = ['u1', 'u2', 'u3'];
const PR = 7;
const idx = (s: string) => parseInt(s.slice(0, 2), 16);

const perm = fc.constantFrom<ApprovalPerm>('ok', 'low', 'unreadable');
const delivery: fc.Arbitrary<HeadDelivery> = fc.record({ fork: fc.boolean(), perm, pusher: perm });
const action: fc.Arbitrary<ApprovalAction> = fc.oneof(
  { weight: 2, arbitrary: delivery.map((d): ApprovalAction => ({ type: 'push', ...d })) },
  { weight: 4, arbitrary: fc.record({ type: fc.constant('approve' as const), user: fc.constantFrom(...USERS), sha: fc.integer({ min: 1, max: K.maxSha }) }) },
  { weight: 1, arbitrary: fc.constant<ApprovalAction>({ type: 'revoke' }) },
  { weight: 3, arbitrary: fc.constant<ApprovalAction>({ type: 'start' }) },
  { weight: 2, arbitrary: fc.constant<ApprovalAction>({ type: 'finish' }) },
);

function abstract(h: Harness, inputs: Map<number, HeadDelivery>): ApprovalState {
  const pr = h.c.getPr(PR)!;
  const head = idx(pr.headSha);
  const cur = h.c.currentReview(PR)!;
  const state = cur.state === 'succeeded' ? 'done' : (cur.state as ApprovalState['state']);
  const approvals = h.c
    .listReviews(PR)
    .filter((r) => r.approval && !r.approval.revokedAt)
    // Approvals that could still authorize something: on a live review, or on the finished review of the current head.
    .filter((r) => ['pending_approval', 'queued', 'running', 'awaiting_human_auth'].includes(r.state) || (r.state === 'succeeded' && r.id === cur.id))
    .map((r) => idx(r.approval!.headSha) + ':' + (r.approval!.channel === 'policy' ? POLICY_APPROVER : r.approval!.approver))
    .sort();
  const shasOf = (a: string) => [...new Set(h.audit.filter((x) => x.action === a).map((x) => idx(x.target.sha!)))].sort();
  // Fork heads as the reviews recorded them; trusted heads are an input history the implementation does not keep.
  const forkShas = [
    ...new Set(
      h.c
        .listReviews(PR)
        .filter((r) => r.isFork)
        .map((r) => idx(r.target.headSha)),
    ),
  ].sort();
  const trustedShas = [...inputs]
    .filter(([, d]) => d.perm === 'ok')
    .map(([n]) => n)
    .sort();
  const pusherShas = [...inputs]
    .filter(([, d]) => d.pusher === 'ok')
    .map(([n]) => n)
    .sort();
  return { head, state, approvals, executed: shasOf('execution_started'), everOk: shasOf('approval_granted'), forkShas, trustedShas, pusherShas };
}

function run(first: HeadDelivery, actions: ApprovalAction[], plant?: (h: Harness) => void, k: ApprovalConstants = K): void {
  const h = harness({ policy: basePolicy({ trust: k.autoApprove ? { autoApproveAuthors: 'write' } : {} }) });
  plant?.(h);
  let delivery = 0;
  const inputs = new Map<number, HeadDelivery>();
  const deliver = (action: 'opened' | 'synchronize', n: number, d: HeadDelivery) => {
    inputs.set(n, d);
    h.c.handlePullRequestEvent({
      deliveryId: 'd' + ++delivery,
      action,
      pr: h.pr(PR, n, { author: K.author, isFork: d.fork }),
      author: { login: K.author, permission: PERMISSION[d.perm] },
      sender: { login: 'u3', permission: PERMISSION[d.pusher] },
    });
  };
  deliver('opened', 1, first);
  let model = approvalInit(k, first);
  expect(abstract(h, inputs)).toEqual(model);

  for (const a of actions) {
    const next = approvalStep(k, model, a);
    const cur = h.c.currentReview(PR)!;
    switch (a.type) {
      case 'push':
        if (next) deliver('synchronize', model.head + 1, a);
        break;
      case 'approve': {
        const r = h.c.approve({ prNumber: PR, sha: sha(a.sha), actor: a.user, permission: K.maintainers.includes(a.user) ? 'maintain' : 'triage', channel: 'comment' });
        expect(r.ok, 'approve ' + JSON.stringify(a)).toBe(next !== null);
        break;
      }
      case 'revoke':
        if (next) expect(h.c.revoke({ reviewId: cur.id, actor: 'u2', permission: 'maintain' }).ok).toBe(true);
        break;
      case 'start':
        expect(h.c.startExecution(cur.id).ok, 'start').toBe(next !== null);
        break;
      case 'finish':
        if (next) {
          finishStages(h.c, cur.id);
          expect(h.c.authorizePublication(cur.id).ok).toBe(true);
          expect(h.c.complete(cur.id).ok).toBe(true);
        } else if (cur.state !== 'succeeded') {
          expect(h.c.authorizePublication(cur.id).ok, 'publication without a running review').toBe(false);
        }
        break;
    }
    if (next) model = next;
    const impl = abstract(h, inputs);
    expect(impl, 'after ' + JSON.stringify(a)).toEqual(model);
    for (const [name, holds] of Object.entries(approvalInvariants)) expect(holds(k, impl), name).toBe(true);
  }
}

describe('approval model conformance', () => {
  it('[AUTHZ-001, AUTHZ-002, AUTHZ-003, AUTHZ-004, AUTHZ-007, AUTHZ-009, VERIFY-004] the coordinator follows Approval.tla over generated event sequences', () => {
    fc.assert(
      fc.property(delivery, fc.array(action, { maxLength: 40, size: 'max' }), (first, actions) => run(first, actions)),
      { numRuns: 10_000 },
    );
  });

  it('[AUTHZ-001, AUTHZ-009, VERIFY-004] without trust.autoApproveAuthors nothing is approved by policy, whatever the author and head', () => {
    fc.assert(
      fc.property(delivery, fc.array(action, { maxLength: 30, size: 'max' }), (first, actions) => run(first, actions, undefined, K_OFF)),
      { numRuns: 2000 },
    );
  });

  it('[AUTHZ-009, VERIFY-004] detects an implementation that approves fork heads by policy', () => {
    const out = fc.check(
      fc.property(delivery, fc.array(action, { maxLength: 20, size: 'max' }), (first, actions) =>
        run(first, actions, (h) => {
          // Planted defect: the policy no longer sees that a head is from a fork.
          const c = h.c as unknown as { handlePullRequestEvent: (e: { pr: { isFork: boolean } }) => unknown };
          const original = c.handlePullRequestEvent.bind(h.c);
          c.handlePullRequestEvent = (e) => original({ ...e, pr: { ...e.pr, isFork: false } });
        }),
      ),
      { numRuns: 2000 },
    );
    expect(out.failed).toBe(true);
  });

  it("[AUTHZ-009, VERIFY-004] detects an implementation that approves by policy on the author's permission alone, ignoring who pushed", () => {
    const out = fc.check(
      fc.property(delivery, fc.array(action, { maxLength: 20, size: 'max' }), (first, actions) =>
        run(first, actions, (h) => {
          // Planted defect: the policy reads the author's permission as the pusher's.
          const c = h.c as unknown as { handlePullRequestEvent: (e: { author?: { login: string; permission: unknown }; sender?: unknown }) => unknown };
          const original = c.handlePullRequestEvent.bind(h.c);
          c.handlePullRequestEvent = (e) => original({ ...e, sender: e.author });
        }),
      ),
      { numRuns: 2000 },
    );
    expect(out.failed).toBe(true);
  });

  it('[VERIFY-004] detects an implementation that keeps approvals across a new commit, with a shrunk counterexample', () => {
    const out = fc.check(
      fc.property(delivery, fc.array(action, { maxLength: 40, size: 'max' }), (first, actions) =>
        run(first, actions, (h) => {
          // Planted defect: a new head no longer supersedes the old review.
          (h.c as unknown as { supersede: () => void }).supersede = () => {};
        }),
      ),
      { numRuns: 2000 },
    );
    expect(out.failed).toBe(true);
    const shrunk = out.counterexample![1] as ApprovalAction[];
    // The smallest failing sequence is an approval followed by a push; shrinking usually reaches it, not always exactly.
    expect(shrunk.length).toBeLessThanOrEqual(8);
    expect(shrunk.some((a) => a.type === 'push')).toBe(true);
  });

  it('[VERIFY-004] detects an implementation that skips the pre-execution authorization check', () => {
    const out = fc.check(
      fc.property(delivery, fc.array(action, { maxLength: 40, size: 'max' }), (first, actions) =>
        run(first, actions, (h) => {
          // Planted defect: starting no longer requires the queued (approved) state.
          const c = h.c as unknown as { startExecution: (id: string) => { ok: boolean }; transition: (id: string, to: string, why: string) => boolean };
          c.startExecution = (id: string) => {
            const review = h.c.snapshot().reviews[id]!;
            if (review.state === 'pending_approval') {
              // force through the state machine by walking the legal edges without an approval
              c.transition(id, 'queued', 'bug');
              c.transition(id, 'running', 'bug');
              return { ok: true };
            }
            return { ok: false };
          };
        }),
      ),
      { numRuns: 2000 },
    );
    expect(out.failed).toBe(true);
  });
});
