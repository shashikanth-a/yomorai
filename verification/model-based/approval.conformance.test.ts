import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Permission } from '@yomorai/schemas';
import { basePolicy, finishAfterPublication, finishStages, harness, sha, type Harness } from '../../packages/core/src/testing.ts';
import {
  approvalInit,
  approvalInvariants,
  approvalStep,
  POLICY_APPROVER,
  writerPossible,
  type ApprovalAction,
  type ApprovalConstants,
  type ApprovalPerm,
  type ApprovalState,
  type HeadDelivery,
  type ReadyDelivery,
} from './models.ts';

/**
 * Conformance of the coordinator to formal/approval/Approval.tla.
 *
 * Mapping from model actions to the implementation:
 *   Init            an `opened` delivery of head 1 (a draft or not)
 *   Push            a `synchronize` delivery carrying the next head SHA (a draft or not)
 *   ReadyForReview  a `ready_for_review` delivery of the current head, no longer a draft
 *                   Each carries whether the head is a fork, the author's live
 *                   permission and the sender's live permission (AUTHZ-009):
 *                   under `write`, ok = write and low = read; under
 *                   `maintain`, ok = maintain and low = write; unreadable =
 *                   null. The sender is another user (u3), so the reads are
 *                   independent. The head's writer is an input history the
 *                   implementation never sees: for a push the sender's read
 *                   is the writer's permission (or unreadable); an opened or
 *                   ready delivery's sender is independent of the writer. An
 *                   approval by policy is the model's PolicyApprover.
 *   Approve(u,s)    Coordinator.approve with u's live permission
 *   Request(u,w)    Coordinator.requestReview of the current head by u with u's live
 *                   permission (maintainers maintain, others write), asking to approve:
 *                   from the dashboard when w (a requester who may not approve gets a
 *                   waiting review), from GitHub otherwise (refused, nothing created).
 *                   A finished head's review is re-run as a new review (LIFE-019).
 *   Revoke          Coordinator.revoke on the current review (model: queued only)
 *   Start           Coordinator.startExecution
 *   Finish          all stages, authorizePublication, complete
 * An action the model does not enable must be refused by the implementation
 * and must leave the abstract state unchanged. A draft head has no review
 * (model state "none").
 */

const K: ApprovalConstants = { maxSha: 6, maintainers: ['u1', 'u2'], author: 'u1', selfApprove: false, autoApprove: true, writeSetting: true };
const K_MAINTAIN: ApprovalConstants = { ...K, writeSetting: false };
const K_OFF: ApprovalConstants = { ...K, autoApprove: false };
const PERMISSION: Record<'write' | 'maintain', Record<ApprovalPerm, Permission | null>> = {
  write: { ok: 'write', low: 'read', unreadable: null },
  maintain: { ok: 'maintain', low: 'write', unreadable: null },
};
const USERS = ['u1', 'u2', 'u3'];
const PR = 7;
const idx = (s: string) => parseInt(s.slice(0, 2), 16);

const perm = fc.constantFrom<ApprovalPerm>('ok', 'low', 'unreadable');
const writer = fc.constantFrom<'ok' | 'low'>('ok', 'low');
/** A delivery of a new head; the generator may produce impossible ones, which the model does not enable. */
const delivery: fc.Arbitrary<HeadDelivery> = fc.record({ fork: fc.boolean(), draft: fc.boolean(), perm, sender: perm, writer });
const ready: fc.Arbitrary<ReadyDelivery> = fc.record({ perm, sender: perm });
/** A possible opening under k: the writer of a same-repository head holds write. */
const opening = (k: ApprovalConstants) => delivery.filter((d) => writerPossible(k, d.fork, d.writer));
const action: fc.Arbitrary<ApprovalAction> = fc.oneof(
  // A push's sender is its writer; mostly generated that way, sometimes not (then the model refuses it).
  { weight: 2, arbitrary: fc.tuple(delivery, fc.boolean()).map(([d, readable]): ApprovalAction => ({ type: 'push', ...d, sender: readable ? d.writer : 'unreadable' })) },
  { weight: 1, arbitrary: delivery.map((d): ApprovalAction => ({ type: 'push', ...d })) },
  { weight: 2, arbitrary: ready.map((d): ApprovalAction => ({ type: 'ready', ...d })) },
  { weight: 4, arbitrary: fc.record({ type: fc.constant('approve' as const), user: fc.constantFrom(...USERS), sha: fc.integer({ min: 1, max: K.maxSha }) }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('request' as const), user: fc.constantFrom(...USERS), mayWait: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant<ApprovalAction>({ type: 'revoke' }) },
  { weight: 3, arbitrary: fc.constant<ApprovalAction>({ type: 'start' }) },
  { weight: 2, arbitrary: fc.constant<ApprovalAction>({ type: 'finish' }) },
);

/** Input histories the implementation does not keep: who wrote each head, and the reads of review-creating deliveries. */
interface Inputs {
  fork: Map<number, boolean>;
  trusted: Set<number>;
  sender: Set<number>;
  writer: Set<number>;
}

function abstract(h: Harness, inputs: Inputs): ApprovalState {
  const pr = h.c.getPr(PR)!;
  const head = idx(pr.headSha);
  const cur = h.c.currentReview(PR);
  const state = !cur ? 'none' : cur.state === 'succeeded' ? 'done' : (cur.state as ApprovalState['state']);
  const approvals = h.c
    .listReviews(PR)
    .filter((r) => r.approval && !r.approval.revokedAt)
    // Approvals that could still authorize something: on a live review, or on the finished review of the current head.
    .filter((r) => ['pending_approval', 'queued', 'running', 'awaiting_human_auth'].includes(r.state) || (r.state === 'succeeded' && r.id === cur?.id))
    .map((r) => idx(r.approval!.headSha) + ':' + (r.approval!.channel === 'policy' ? POLICY_APPROVER : r.approval!.approver))
    .sort();
  const shasOf = (a: string) => [...new Set(h.audit.filter((x) => x.action === a).map((x) => idx(x.target.sha!)))].sort();
  // Fork heads as the reviews recorded them; a draft head without a review, as it was delivered.
  const reviewed = new Set(h.c.listReviews(PR).map((r) => idx(r.target.headSha)));
  const forkShas = [
    ...new Set([
      ...h.c
        .listReviews(PR)
        .filter((r) => r.isFork)
        .map((r) => idx(r.target.headSha)),
      ...[...inputs.fork].filter(([n, fork]) => fork && !reviewed.has(n)).map(([n]) => n),
    ]),
  ].sort();
  const sorted = (xs: Set<number>) => [...xs].sort();
  return {
    head,
    state,
    approvals,
    executed: shasOf('execution_started'),
    everOk: shasOf('approval_granted'),
    forkShas,
    trustedShas: sorted(inputs.trusted),
    senderShas: sorted(inputs.sender),
    writerShas: sorted(inputs.writer),
  };
}

function run(first: HeadDelivery, actions: ApprovalAction[], plant?: (h: Harness) => void, k: ApprovalConstants = K): void {
  const setting = k.writeSetting ? 'write' : 'maintain';
  const h = harness({ policy: basePolicy({ trust: k.autoApprove ? { autoApproveAuthors: setting } : {} }) });
  plant?.(h);
  let delivery = 0;
  let draft = first.draft;
  const inputs: Inputs = { fork: new Map(), trusted: new Set(), sender: new Set(), writer: new Set() };
  const deliver = (action: 'opened' | 'synchronize' | 'ready_for_review', n: number, fork: boolean, isDraft: boolean, d: ReadyDelivery) => {
    inputs.fork.set(n, fork);
    draft = isDraft;
    if (!isDraft) {
      if (d.perm === 'ok') inputs.trusted.add(n);
      if (d.sender === 'ok') inputs.sender.add(n);
    }
    h.c.handlePullRequestEvent({
      deliveryId: 'd' + ++delivery,
      action,
      pr: h.pr(PR, n, { author: K.author, isFork: fork, isDraft }),
      author: { login: K.author, permission: PERMISSION[setting][d.perm] },
      sender: { login: 'u3', permission: PERMISSION[setting][d.sender] },
    });
  };
  let model = approvalInit(k, first)!;
  if (first.writer === 'ok') inputs.writer.add(1);
  deliver('opened', 1, first.fork, first.draft, first);
  expect(abstract(h, inputs)).toEqual(model);

  for (const a of actions) {
    const next = approvalStep(k, model, a);
    const cur = h.c.currentReview(PR);
    switch (a.type) {
      case 'push':
        if (next) {
          if (a.writer === 'ok') inputs.writer.add(model.head + 1);
          deliver('synchronize', model.head + 1, a.fork, a.draft, a);
        }
        break;
      case 'ready':
        if (next) deliver('ready_for_review', model.head, model.forkShas.includes(model.head), false, a);
        break;
      case 'approve': {
        const r = h.c.approve({ prNumber: PR, sha: sha(a.sha), actor: a.user, permission: K.maintainers.includes(a.user) ? 'maintain' : 'triage', channel: 'comment' });
        expect(r.ok, 'approve ' + JSON.stringify(a)).toBe(next !== null);
        break;
      }
      case 'request': {
        const r = h.c.requestReview({
          pr: h.pr(PR, model.head, { author: K.author, isFork: model.forkShas.includes(model.head), isDraft: draft }),
          actor: a.user,
          permission: K.maintainers.includes(a.user) ? 'maintain' : 'write',
          trigger: 'api',
          deliveryId: 'r' + ++delivery,
          approve: { channel: a.mayWait ? 'dashboard' : 'comment', required: !a.mayWait },
        });
        // A queued or running review is returned unchanged (or, from GitHub, the request of someone who may not
        // approve is refused); the abstract state is compared below. Elsewhere what the model does not enable is refused.
        const live = model.state === 'queued' || model.state === 'running';
        if (!live) expect(r.ok, 'request ' + JSON.stringify(a)).toBe(next !== null);
        if (next && r.ok) expect(r.approved).toBe(next.state === 'queued');
        break;
      }
      case 'revoke':
        if (next) expect(h.c.revoke({ reviewId: cur!.id, actor: 'u2', permission: 'maintain' }).ok).toBe(true);
        break;
      case 'start':
        if (cur) expect(h.c.startExecution(cur.id).ok, 'start').toBe(next !== null);
        else expect(next, 'start without a review').toBeNull();
        break;
      case 'finish':
        if (next) {
          finishStages(h.c, cur!.id);
          expect(h.c.authorizePublication(cur!.id).ok).toBe(true);
          finishAfterPublication(h.c, cur!.id);
          expect(h.c.complete(cur!.id).ok).toBe(true);
        } else if (cur && cur.state !== 'succeeded') {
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
  it('[AUTHZ-001, AUTHZ-002, AUTHZ-003, AUTHZ-004, AUTHZ-007, AUTHZ-009, AUTHZ-010, LIFE-019, VERIFY-004] the coordinator follows Approval.tla over generated event sequences', () => {
    fc.assert(
      fc.property(opening(K), fc.array(action, { maxLength: 40, size: 'max' }), (first, actions) => run(first, actions)),
      { numRuns: 10_000 },
    );
  });

  it('[AUTHZ-009, VERIFY-004] under maintain the coordinator follows Approval.tla too: only a push is approved by policy', () => {
    fc.assert(
      fc.property(opening(K_MAINTAIN), fc.array(action, { maxLength: 40, size: 'max' }), (first, actions) => run(first, actions, undefined, K_MAINTAIN)),
      { numRuns: 5000 },
    );
  });

  it('[AUTHZ-009, VERIFY-004] a draft pushed by a collaborator below maintain, then marked ready by a maintainer, waits; the same sequence under write is approved', () => {
    const draft: HeadDelivery = { fork: false, draft: true, perm: 'ok', sender: 'ok', writer: 'ok' };
    const steps: ApprovalAction[] = [
      { type: 'push', fork: false, draft: true, perm: 'ok', sender: 'low', writer: 'low' },
      { type: 'ready', perm: 'ok', sender: 'ok' },
    ];
    const end = steps.reduce<ApprovalState>((m, a) => approvalStep(K_MAINTAIN, m, a)!, approvalInit(K_MAINTAIN, draft)!);
    expect(end).toMatchObject({ head: 2, state: 'pending_approval', approvals: [] });
    run(draft, [...steps, { type: 'start' }], undefined, K_MAINTAIN);
    // Under write the collaborator holds write, which meets the setting: the ready head is approved by policy.
    const writeSteps: ApprovalAction[] = [{ ...steps[0]!, sender: 'ok', writer: 'ok' } as ApprovalAction, steps[1]!];
    expect(writeSteps.reduce<ApprovalState>((m, a) => approvalStep(K, m, a)!, approvalInit(K, draft)!)).toMatchObject({ state: 'queued', approvals: ['2:' + POLICY_APPROVER] });
    run(draft, [...writeSteps, { type: 'start' }]);
  });

  it('[AUTHZ-009, VERIFY-004] detects an implementation that approves an opened or ready-for-review head by policy under maintain', () => {
    // Planted defect: the coordinator treats every delivery as a push, so the action rule no longer applies.
    const plant = (h: Harness) => {
      const c = h.c as unknown as { handlePullRequestEvent: (e: { action: string }) => unknown };
      const original = c.handlePullRequestEvent.bind(h.c);
      c.handlePullRequestEvent = (e) => original({ ...e, action: e.action === 'closed' ? e.action : 'synchronize' });
    };
    const draft: HeadDelivery = { fork: false, draft: true, perm: 'ok', sender: 'ok', writer: 'ok' };
    expect(() =>
      run(
        draft,
        [
          { type: 'push', fork: false, draft: true, perm: 'ok', sender: 'low', writer: 'low' },
          { type: 'ready', perm: 'ok', sender: 'ok' },
        ],
        plant,
        K_MAINTAIN,
      ),
    ).toThrow();
    const out = fc.check(
      fc.property(opening(K_MAINTAIN), fc.array(action, { maxLength: 20, size: 'max' }), (first, actions) => run(first, actions, plant, K_MAINTAIN)),
      { numRuns: 2000 },
    );
    expect(out.failed).toBe(true);
  });

  it('[AUTHZ-001, AUTHZ-009, VERIFY-004] without trust.autoApproveAuthors nothing is approved by policy, whatever the author and head', () => {
    fc.assert(
      fc.property(opening(K_OFF), fc.array(action, { maxLength: 30, size: 'max' }), (first, actions) => run(first, actions, undefined, K_OFF)),
      { numRuns: 2000 },
    );
  });

  it('[AUTHZ-010, LIFE-019, VERIFY-004] a re-run of a finished review is a new review, approved only by someone who may approve', () => {
    const open: HeadDelivery = { fork: false, draft: false, perm: 'low', sender: 'low', writer: 'ok' };
    const finished: ApprovalAction[] = [{ type: 'approve', user: 'u2', sha: 1 }, { type: 'start' }, { type: 'finish' }];
    // A collaborator's re-run from the dashboard waits; from GitHub it is refused; a maintainer's runs.
    const steps: ApprovalAction[] = [
      ...finished,
      { type: 'request', user: 'u3', mayWait: false },
      { type: 'request', user: 'u3', mayWait: true },
      { type: 'request', user: 'u1', mayWait: true },
      { type: 'request', user: 'u2', mayWait: false },
      { type: 'request', user: 'u2', mayWait: true },
      { type: 'start' },
      { type: 'finish' },
      { type: 'request', user: 'u2', mayWait: false },
      { type: 'start' },
    ];
    const end = steps.reduce<ApprovalState>((m, a) => approvalStep(K_OFF, m, a) ?? m, approvalInit(K_OFF, open)!);
    expect(end).toMatchObject({ head: 1, state: 'running', approvals: ['1:u2'], executed: [1] });
    run(open, steps, undefined, K_OFF);
  });

  it('[AUTHZ-010, LIFE-019, VERIFY-004] detects an implementation whose request approves the head without the permission to approve', () => {
    const plant = (h: Harness) => {
      // Planted defect: a request skips the approver validation (threshold, self-approval, forks).
      const c = h.c as unknown as { requestReview: (i: unknown) => unknown; approvalDenial: (...a: unknown[]) => unknown };
      const original = c.requestReview.bind(h.c);
      const deny = c.approvalDenial;
      c.requestReview = (i) => {
        c.approvalDenial = () => null;
        try {
          return original(i);
        } finally {
          c.approvalDenial = deny;
        }
      };
    };
    expect(() => run({ fork: false, draft: false, perm: 'low', sender: 'low', writer: 'ok' }, [{ type: 'request', user: 'u3', mayWait: true }], plant, K_OFF)).toThrow();
    const out = fc.check(
      fc.property(opening(K), fc.array(action, { maxLength: 20, size: 'max' }), (first, actions) => run(first, actions, plant)),
      { numRuns: 2000 },
    );
    expect(out.failed).toBe(true);
  });

  it('[AUTHZ-009, VERIFY-004] detects an implementation that approves fork heads by policy', () => {
    const out = fc.check(
      fc.property(opening(K), fc.array(action, { maxLength: 20, size: 'max' }), (first, actions) =>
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
      fc.property(opening(K), fc.array(action, { maxLength: 20, size: 'max' }), (first, actions) =>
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
      fc.property(opening(K), fc.array(action, { maxLength: 40, size: 'max' }), (first, actions) =>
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
      fc.property(opening(K), fc.array(action, { maxLength: 40, size: 'max' }), (first, actions) =>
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
