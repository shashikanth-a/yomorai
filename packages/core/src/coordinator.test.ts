import { describe, expect, it } from 'vitest';
import { STAGES, TERMINAL_STATES, type ReviewState } from '@yomorai/schemas';
import { Coordinator } from './coordinator.ts';
import { canTransition, TRANSITIONS } from './lifecycle.ts';
import { SequentialIds } from './ports.ts';
import { basePolicy, finishAfterPublication, finishStages, harness, sha } from './testing.ts';
import { evaluateTrigger } from './triggers.ts';

const running = () => {
  const h = harness();
  const r = h.deliver('d1', 'opened', h.pr(7, 1));
  h.approve(7, 1);
  h.c.startExecution(r.reviewId!);
  return { h, id: r.reviewId! };
};

describe('review target and state machine', () => {
  it('[DASH-011] a review keeps the title of the event that created it, and a later event of the pull request renames its reviews', () => {
    const h = harness();
    const a = h.deliver('d1', 'opened', h.pr(7, 1, { title: 'Round the primary button' }));
    expect(h.c.getReview(a.reviewId!)!.prTitle).toBe('Round the primary button');
    const other = h.deliver('d2', 'opened', h.pr(8, 1, { title: 'Another change' }));
    const b = h.deliver('d3', 'synchronize', h.pr(7, 2, { title: 'Round the primary button' }));
    h.deliver('d4', 'edited', h.pr(7, 2, { title: 'Rounder buttons' }));
    expect(h.c.getReview(a.reviewId!)!.prTitle).toBe('Rounder buttons');
    expect(h.c.getReview(b.reviewId!)!.prTitle).toBe('Rounder buttons');
    expect(h.c.getReview(other.reviewId!)!.prTitle).toBe('Another change');
    expect(h.persisted()!.reviews[b.reviewId!]!.prTitle).toBe('Rounder buttons');
    // An event without a title (a source that does not carry it) changes nothing; nor does a stale one.
    h.deliver('d5', 'labeled', h.pr(7, 2));
    h.deliver('d6', 'edited', { ...h.pr(7, 2, { title: 'Old name' }), seq: 0 });
    expect(h.c.getReview(b.reviewId!)!.prTitle).toBe('Rounder buttons');
    const untitled = h.deliver('d7', 'opened', h.pr(9, 1));
    expect('prTitle' in h.c.getReview(untitled.reviewId!)!).toBe(false);
  });

  it("[DASH-011] a title read from GitHub fills in the reviews of its pull request stored without one, and never replaces an event's title", () => {
    const h = harness();
    const a = h.deliver('d1', 'opened', h.pr(7, 1));
    const b = h.deliver('d2', 'synchronize', h.pr(7, 2));
    const titled = h.deliver('d3', 'opened', h.pr(8, 1, { title: 'From the event' }));
    expect(h.c.backfillTitle(7, 'From GitHub')).toBe(2);
    expect(h.persisted()!.reviews[a.reviewId!]!.prTitle).toBe('From GitHub');
    expect(h.c.getReview(b.reviewId!)!.prTitle).toBe('From GitHub');
    expect(h.c.backfillTitle(8, 'Older read')).toBe(0);
    expect(h.c.getReview(titled.reviewId!)!.prTitle).toBe('From the event');
    expect(h.c.backfillTitle(7, '')).toBe(0);
  });

  it('[LIFE-001] binds a review to repository, PR, base and head, and a new head creates a new review', () => {
    const h = harness();
    const a = h.deliver('d1', 'opened', h.pr(7, 1));
    const before = h.c.getReview(a.reviewId!)!.target;
    const b = h.deliver('d2', 'synchronize', h.pr(7, 2));
    expect(b.outcome).toBe('created');
    expect(b.reviewId).not.toBe(a.reviewId);
    expect(b.superseded).toEqual([a.reviewId]);
    const old = h.c.getReview(a.reviewId!)!;
    expect(old.target).toEqual(before);
    expect(old.state).toBe('superseded');
    expect(old.supersededBy).toBe(b.reviewId);
    expect(h.c.getReview(b.reviewId!)!.target).toMatchObject({ repository: 'acme/shop', prNumber: 7, headSha: sha(2), baseSha: sha(0) });
  });

  it('[LIFE-002] permits exactly the transitions in the published table, and terminal states are final', () => {
    const states = Object.keys(TRANSITIONS) as ReviewState[];
    expect(states).toHaveLength(9);
    for (const t of TERMINAL_STATES) expect(TRANSITIONS[t]).toEqual([]);
    for (const from of states) for (const to of states) expect(canTransition(from, to)).toBe(TRANSITIONS[from].includes(to));
    expect(canTransition('pending_approval', 'running')).toBe(false);
    expect(canTransition('queued', 'succeeded')).toBe(false);
  });

  it('[LIFE-002] rejects an illegal transition, leaves the state unchanged and records the attempt', () => {
    const { h, id } = running();
    h.c.cancel({ reviewId: id, reason: 'manual', actor: { type: 'user', id: 'maint-mia' } });
    expect(h.c.transition(id, 'running', 'test')).toBe(false);
    expect(h.c.getReview(id)!.state).toBe('cancelled');
    expect(h.c.snapshot().rejectedTransitions).toEqual([expect.objectContaining({ reviewId: id, from: 'cancelled', to: 'running' })]);
    expect(h.c.startExecution(id).ok).toBe(false);
    expect(h.c.complete(id).ok).toBe(false);
    expect(h.c.getReview(id)!.state).toBe('cancelled');
  });

  it('[LIFE-003] records per-stage status, attempts, times and error code, and skips downstream stages after a failure', () => {
    const { h, id } = running();
    expect(h.c.getReview(id)!.stages.map((s) => s.stage)).toEqual([...STAGES]);
    expect(h.c.stageStarted(id, 'discover_deployments')).toEqual({ run: true, attempt: 1 });
    h.clock.advance(500);
    expect(h.c.stageStarted(id, 'discover_deployments')).toEqual({ run: true, attempt: 2 });
    h.c.stageFinished(id, 'discover_deployments', { status: 'failed', errorCode: 'preview_not_found_for_sha', message: 'no preview' });
    h.c.fail(id, { code: 'preview_not_found_for_sha', message: 'no preview', stage: 'discover_deployments' });
    const r = h.c.getReview(id)!;
    expect(r.state).toBe('failed');
    expect(r.failure).toMatchObject({ code: 'preview_not_found_for_sha', stage: 'discover_deployments' });
    expect(r.stages[0]).toMatchObject({ status: 'failed', attempts: 2, errorCode: 'preview_not_found_for_sha' });
    expect(r.stages[0]!.startedAt).not.toBeNull();
    expect(r.stages[0]!.endedAt).not.toBeNull();
    expect(r.stages.slice(1).every((s) => s.status === 'skipped')).toBe(true);
  });
});

describe('event intake', () => {
  it('[LIFE-004] processes a duplicate delivery once', () => {
    const h = harness();
    const snap = h.pr(7, 1);
    expect(h.deliver('d1', 'opened', snap).outcome).toBe('created');
    expect(h.deliver('d1', 'opened', snap).outcome).toBe('duplicate');
    expect(h.c.listReviews()).toHaveLength(1);
  });

  it('[LIFE-004] two different events for the same head yield one review', () => {
    const h = harness();
    const a = h.deliver('d1', 'opened', h.pr(7, 1));
    const b = h.deliver('d2', 'synchronize', h.pr(7, 1));
    expect(b).toMatchObject({ outcome: 'existing', reviewId: a.reviewId });
    expect(h.c.listReviews()).toHaveLength(1);
  });

  it('[LIFE-004] ignores an event for an older head that arrives after a newer one', () => {
    const h = harness();
    const older = h.pr(7, 1);
    const newer = h.pr(7, 2);
    h.deliver('d-new', 'synchronize', newer);
    expect(h.deliver('d-old', 'opened', older).outcome).toBe('stale');
    expect(h.c.listReviews().map((r) => r.target.headSha)).toEqual([sha(2)]);
  });

  it('[LIFE-004] starts at most one execution per target however often it is asked', () => {
    const { h, id } = running();
    expect(h.c.startExecution(id).ok).toBe(false);
    expect(h.audit.filter((a) => a.action === 'execution_started')).toHaveLength(1);
  });

  it('[LIFE-010] applies event, base-branch, draft, label and path filters', () => {
    const t = basePolicy({ triggers: { baseBranches: ['main', 'release/*'], labels: ['review-me'], paths: ['apps/web/**'] } }).triggers;
    const ok = { action: 'opened', baseRef: 'main', isDraft: false, labels: ['review-me'], changedPaths: ['apps/web/src/a.tsx'] };
    expect(evaluateTrigger(t, ok)).toEqual({ create: true });
    expect(evaluateTrigger(t, { ...ok, action: 'labeled' })).toEqual({ create: false, reason: 'event_not_enabled' });
    expect(evaluateTrigger(t, { ...ok, baseRef: 'develop' })).toEqual({ create: false, reason: 'base_branch' });
    expect(evaluateTrigger(t, { ...ok, baseRef: 'release/1.2' })).toEqual({ create: true });
    expect(evaluateTrigger(t, { ...ok, isDraft: true })).toEqual({ create: false, reason: 'draft' });
    expect(evaluateTrigger(t, { ...ok, labels: [] })).toEqual({ create: false, reason: 'labels' });
    expect(evaluateTrigger(t, { ...ok, changedPaths: ['docs/readme.md'] })).toEqual({ create: false, reason: 'paths' });
    expect(evaluateTrigger(t, { ...ok, changedPaths: undefined })).toEqual({ create: false, reason: 'paths_unknown' });
  });

  it('[LIFE-010] creates no review for a PR outside the path filter or in draft, and one when it is marked ready', () => {
    const h = harness({ policy: basePolicy({ triggers: { paths: ['apps/web/**'] } }) });
    expect(h.deliver('d1', 'opened', h.pr(7, 1), ['docs/guide.md'])).toMatchObject({ outcome: 'not_triggered', reason: 'paths' });
    expect(h.c.listReviews()).toHaveLength(0);

    const g = harness();
    expect(g.deliver('d1', 'opened', g.pr(8, 1, { isDraft: true }))).toMatchObject({ outcome: 'not_triggered', reason: 'draft' });
    expect(g.deliver('d2', 'ready_for_review', g.pr(8, 1)).outcome).toBe('created');
  });

  it('[LIFE-010] someone with write can request a review explicitly; without the right to approve it waits for approval', () => {
    const h = harness({ policy: basePolicy({ triggers: { events: [] } }) });
    expect(h.deliver('d1', 'opened', h.pr(7, 1)).outcome).toBe('not_triggered');
    expect(h.c.requestReview({ pr: h.pr(7, 1), actor: 'someone', permission: 'read', trigger: 'command' })).toMatchObject({ ok: false, reason: 'insufficient_permission' });
    const r = h.c.requestReview({ pr: h.pr(7, 1), actor: 'wri-wes', permission: 'write', trigger: 'api' });
    expect(r).toMatchObject({ ok: true, created: true, rerun: false, approved: false, state: 'pending_approval' });
    expect(h.c.currentReview(7)!.state).toBe('pending_approval');
  });
});

describe('re-run and approval by request (LIFE-019, AUTHZ-010)', () => {
  /** A pull request whose head's review finished in `end`. */
  const finished = (end: 'succeeded' | 'failed' | 'cancelled' | 'budget_exhausted') => {
    const h = harness();
    const first = h.deliver('d1', 'opened', h.pr(7, 1)).reviewId!;
    if (end === 'cancelled') h.c.cancel({ reviewId: first, reason: 'cancelled_by_maintainer', actor: { type: 'user', id: 'maint-mia' } });
    else {
      h.approve(7, 1);
      h.c.startExecution(first);
      if (end === 'succeeded') {
        finishStages(h.c, first);
        h.c.authorizePublication(first);
        finishAfterPublication(h.c, first);
        h.c.complete(first);
      } else h.c.fail(first, { code: end === 'failed' ? 'internal' : 'budget_exhausted', message: end, stage: null });
    }
    expect(h.c.getReview(first)!.state).toBe(end);
    return { h, first };
  };
  const dashboard = { channel: 'dashboard', required: false } as const;

  for (const end of ['succeeded', 'failed', 'cancelled', 'budget_exhausted'] as const) {
    it(`[LIFE-019, AUTHZ-010] a maintainer's re-run of a ${end} review creates a new review of the same target, approved and queued, and keeps the old one`, () => {
      const { h, first } = finished(end);
      const before = h.c.getReview(first)!;
      const r = h.c.requestReview({ pr: h.pr(7, 1), actor: 'maint-mia', permission: 'maintain', trigger: 'api', approve: dashboard });
      expect(r).toMatchObject({ ok: true, created: true, rerun: true, approved: true, state: 'queued' });
      if (!r.ok) return;
      expect(r.reviewId).not.toBe(first);
      expect(h.c.getReview(first)).toEqual(before);
      const fresh = h.c.getReview(r.reviewId)!;
      expect(fresh).toMatchObject({ trigger: 'rerun', target: before.target, approval: { approver: 'maint-mia', channel: 'dashboard', headSha: sha(1), revokedAt: null } });
      // The newest review is the target's current one; the stages start from scratch.
      expect(h.c.currentReview(7)!.id).toBe(r.reviewId);
      expect(h.c.snapshot().byTarget['7:' + sha(1)]).toBe(r.reviewId);
      expect(fresh.stages.every((st) => st.status === 'pending' && st.attempts === 0)).toBe(true);
      expect(
        h.c
          .listReviews(7)
          .map((x) => x.id)
          .sort(),
      ).toEqual([first, r.reviewId].sort());
      expect(h.audit.find((x) => x.action === 'review_rerun')).toMatchObject({
        actor: { id: 'maint-mia' },
        target: { reviewId: r.reviewId, sha: sha(1) },
        reason: 'rerun_of:' + first + ';was:' + end,
      });
      expect(h.audit.filter((x) => x.action === 'approval_granted').at(-1)).toMatchObject({ actor: { id: 'maint-mia' }, target: { reviewId: r.reviewId }, reason: 'channel:dashboard;rerun' });
      // It runs, and publishes for the current head; the old review cannot.
      expect(h.c.startExecution(r.reviewId)).toEqual({ ok: true });
      finishStages(h.c, r.reviewId);
      expect(h.c.authorizePublication(r.reviewId).ok).toBe(true);
      expect(h.c.authorizePublication(first).ok).toBe(false);
    });
  }

  it('[LIFE-019, LIFE-001] a live review of the head is returned, never a second one; a waiting one is approved by a maintainer who asks', () => {
    const h = harness();
    const first = h.deliver('d1', 'opened', h.pr(7, 1)).reviewId!;
    // A collaborator asks: the waiting review is returned, still waiting, with the reason.
    expect(h.c.requestReview({ pr: h.pr(7, 1), actor: 'wri-wes', permission: 'write', trigger: 'api', approve: dashboard })).toMatchObject({
      ok: true,
      reviewId: first,
      created: false,
      approved: false,
      state: 'pending_approval',
      waiting: { reason: 'insufficient_permission' },
    });
    // A maintainer asks: that same review is approved.
    expect(h.c.requestReview({ pr: h.pr(7, 1), actor: 'maint-mia', permission: 'maintain', trigger: 'api', approve: dashboard })).toMatchObject({
      ok: true,
      reviewId: first,
      created: false,
      approved: true,
      state: 'queued',
    });
    h.c.startExecution(first);
    // Running: asked again from anywhere, the running review is returned and nothing else is created.
    for (const actor of ['maint-mia', 'wri-wes']) {
      expect(h.c.requestReview({ pr: h.pr(7, 1), actor, permission: actor === 'maint-mia' ? 'maintain' : 'write', trigger: 'api', approve: dashboard })).toMatchObject({
        ok: true,
        reviewId: first,
        created: false,
        approved: false,
        state: 'running',
      });
    }
    expect(h.c.listReviews(7)).toHaveLength(1);
  });

  it('[LIFE-019, LIFE-004] two requests one after the other: the second finds the review the first created', () => {
    const { h, first } = finished('succeeded');
    const a = h.c.requestReview({ pr: h.pr(7, 1), actor: 'wri-wes', permission: 'write', trigger: 'api', approve: dashboard });
    const b = h.c.requestReview({ pr: h.pr(7, 1), actor: 'wri-wes', permission: 'write', trigger: 'api', approve: dashboard });
    expect(a).toMatchObject({ ok: true, created: true, rerun: true, state: 'pending_approval' });
    expect(b).toMatchObject({ ok: true, created: false, rerun: false, state: 'pending_approval' });
    expect(a.ok && b.ok && a.reviewId === b.reviewId && a.reviewId !== first).toBe(true);
    expect(h.c.listReviews(7)).toHaveLength(2);
  });

  it('[LIFE-004, LIFE-019] a request repeated under the same delivery id changes nothing and gets the first answer', () => {
    const { h, first } = finished('failed');
    const ask = (actor: string, permission: 'maintain' | 'write', deliveryId: string) =>
      h.c.requestReview({ pr: h.pr(7, 1), actor, permission, trigger: 'command', deliveryId, approve: { channel: 'check_run', required: true } });
    const one = ask('maint-mia', 'maintain', 'rerequest-1');
    expect(one).toMatchObject({ ok: true, created: true, rerun: true, approved: true });
    const again = ask('maint-mia', 'maintain', 'rerequest-1');
    expect(again).toMatchObject({ ok: true, duplicate: true, created: false, approved: false });
    expect(one.ok && again.ok && again.reviewId === one.reviewId).toBe(true);
    // A refused delivery is refused once and stays refused.
    expect(ask('wri-wes', 'write', 'rerequest-2')).toMatchObject({ ok: false, reason: 'insufficient_permission' });
    expect(ask('wri-wes', 'write', 'rerequest-2')).toMatchObject({ ok: false, reason: 'duplicate', duplicate: true });
    expect(h.c.listReviews(7).map((r) => r.id)).toEqual([first, one.ok ? one.reviewId : '']);
    expect(h.audit.filter((x) => x.action === 'approval_granted' && x.target.reviewId !== first)).toHaveLength(1);
    // The re-run names the review it re-ran.
    expect(one).toMatchObject({ rerunOf: first });
  });

  it('[LIFE-004] request delivery ids live in the bounded delivery memory: the oldest are forgotten, nothing grows without bound', () => {
    const h = harness();
    const c = new Coordinator(h.c.snapshot(), basePolicy(), { clock: h.clock, ids: new SequentialIds(), deliveryMemory: 3 });
    for (let i = 1; i <= 5; i++) {
      h.clock.advance(1000);
      c.requestReview({ pr: h.pr(7, 1), actor: 'wri-wes', permission: 'write', trigger: 'api', deliveryId: 'req-' + i });
    }
    expect(Object.keys(c.snapshot().deliveries).sort()).toEqual(['req-3', 'req-4', 'req-5']);
    expect(c.requestReview({ pr: h.pr(7, 1), actor: 'wri-wes', permission: 'write', trigger: 'api', deliveryId: 'req-5' })).toMatchObject({ duplicate: true });
    expect(c.listReviews(7)).toHaveLength(1);
  });

  it('[AUTHZ-010, AUDIT-007] from GitHub a requester who may not approve is refused, audited when a collaborator, and nothing is created', () => {
    const { h, first } = finished('succeeded');
    const fromGitHub = { channel: 'comment', required: true } as const;
    const before = h.c.snapshot();
    for (const [actor, permission, reason] of [
      ['wri-wes', 'write', 'insufficient_permission'],
      ['tri-tom', 'triage', 'insufficient_permission'],
      ['dev-ada', 'admin', 'self_approval_not_allowed'],
    ] as const) {
      const audited = h.audit.length;
      expect(h.c.requestReview({ pr: h.pr(7, 1), actor, permission, trigger: 'command', approve: fromGitHub })).toMatchObject({ ok: false, reason });
      // AUDIT-007: below write, the refusal is not audited.
      if (permission === 'triage') expect(h.audit).toHaveLength(audited);
      else expect(h.audit.at(-1)).toMatchObject({ action: 'approval_denied', actor: { id: actor }, reason: reason + ';request:comment' });
    }
    expect(h.c.listReviews(7).map((r) => r.id)).toEqual([first]);
    expect(h.c.snapshot().reviews).toEqual(before.reviews);
    // From the dashboard the same collaborator gets a review that waits.
    expect(h.c.requestReview({ pr: h.pr(7, 1), actor: 'wri-wes', permission: 'write', trigger: 'api', approve: dashboard })).toMatchObject({
      ok: true,
      created: true,
      approved: false,
      state: 'pending_approval',
    });
  });

  it('[AUTHZ-010] the author follows allowSelfApproval, and a maintainer re-running a fork pull request approves it when forks are allowed', () => {
    const self = harness({ policy: basePolicy({ trust: { allowSelfApproval: true } }) });
    self.deliver('d1', 'opened', self.pr(7, 1, { author: 'maint-mia' }));
    expect(
      self.c.requestReview({ pr: self.pr(7, 1, { author: 'maint-mia' }), actor: 'maint-mia', permission: 'maintain', trigger: 'command', approve: { channel: 'comment', required: true } }),
    ).toMatchObject({
      ok: true,
      approved: true,
    });

    const fork = harness({ policy: basePolicy({ trust: { forks: { allow: true, allowAuthenticatedProfiles: false } } }) });
    fork.deliver('d1', 'opened', fork.pr(7, 1, { isFork: true }));
    const r = fork.c.requestReview({ pr: fork.pr(7, 1, { isFork: true }), actor: 'maint-mia', permission: 'maintain', trigger: 'command', approve: { channel: 'check_run', required: true } });
    expect(r).toMatchObject({ ok: true, approved: true, state: 'queued' });
    expect(fork.c.getReview(r.ok ? r.reviewId : '')!.approval).toMatchObject({ approver: 'maint-mia', channel: 'check_run' });

    const closed = harness({ policy: basePolicy({ trust: { forks: { allow: false, allowAuthenticatedProfiles: false } } }) });
    // From GitHub and from the dashboard, by anyone: a review that could never be approved is not created to wait.
    expect(
      closed.c.requestReview({ pr: closed.pr(7, 1, { isFork: true }), actor: 'maint-mia', permission: 'maintain', trigger: 'command', approve: { channel: 'comment', required: true } }),
    ).toMatchObject({ ok: false, reason: 'forks_not_allowed' });
    for (const actor of ['maint-mia', 'wri-wes']) {
      expect(closed.c.requestReview({ pr: closed.pr(7, 1, { isFork: true }), actor, permission: actor === 'maint-mia' ? 'maintain' : 'write', trigger: 'api', approve: dashboard })).toMatchObject({
        ok: false,
        reason: 'forks_not_allowed',
        message: 'This repository does not run reviews for pull requests from forks.',
      });
    }
    expect(closed.c.listReviews(7)).toEqual([]);
  });

  it('[LIFE-019] a review superseded by a newer commit is re-run when that commit is the head again', () => {
    const h = harness();
    const first = h.deliver('d1', 'opened', h.pr(7, 1)).reviewId!;
    h.deliver('d2', 'synchronize', h.pr(7, 2));
    expect(h.c.getReview(first)!.state).toBe('superseded');
    // A force-push back to the first commit: its review was superseded, so a request creates a new one.
    const r = h.c.requestReview({ pr: h.pr(7, 1), actor: 'maint-mia', permission: 'maintain', trigger: 'api', approve: dashboard });
    expect(r).toMatchObject({ ok: true, created: true, rerun: true, approved: true });
    expect(h.c.currentReview(7)!.id).toBe(r.ok ? r.reviewId : '');
  });
});

describe('approval', () => {
  it('[AUTHZ-001] a review waits in pending_approval until a maintainer approves; no author is exempt', () => {
    const h = harness();
    const r = h.deliver('d1', 'opened', h.pr(7, 1, { author: 'admin-al' }));
    expect(h.c.getReview(r.reviewId!)!.state).toBe('pending_approval');
    expect(h.c.startExecution(r.reviewId!)).toEqual({ ok: false, reason: 'not_queued:pending_approval' });
    // An admin's own pull request still needs someone's approval.
    expect(h.approve(7, 1, 'admin-al', 'admin')).toMatchObject({ ok: false, reason: 'self_approval_not_allowed' });
    expect(h.c.getReview(r.reviewId!)!.state).toBe('pending_approval');
  });

  it('[AUTHZ-002] records approver, time and the full 40-character head SHA', () => {
    const h = harness();
    h.deliver('d1', 'opened', h.pr(7, 1));
    const a = h.c.approve({ prNumber: 7, sha: sha(1).slice(0, 7), actor: 'maint-mia', permission: 'maintain', channel: 'comment' });
    expect(a).toMatchObject({ ok: true });
    if (a.ok) {
      expect(a.approval.headSha).toBe(sha(1));
      expect(a.approval.headSha).toHaveLength(40);
      expect(a.approval).toMatchObject({ approver: 'maint-mia', channel: 'comment', permission: 'maintain' });
      expect(a.approval.approvedAt).toMatch(/^2026-/);
    }
  });

  it('[AUTHZ-002] rejects an approval that names a different SHA, naming both', () => {
    const h = harness();
    h.deliver('d1', 'opened', h.pr(7, 1));
    h.deliver('d2', 'synchronize', h.pr(7, 2));
    const a = h.approve(7, 1);
    expect(a).toMatchObject({ ok: false, reason: 'sha_mismatch' });
    if (!a.ok) {
      expect(a.message).toContain(sha(1));
      expect(a.message).toContain(sha(2));
    }
    expect(h.c.currentReview(7)!.state).toBe('pending_approval');
    expect(h.c.approve({ prNumber: 7, sha: 'abc', actor: 'maint-mia', permission: 'maintain', channel: 'cli' })).toMatchObject({ ok: false, reason: 'sha_too_short' });
  });

  it('[AUTHZ-003] a new head commit invalidates the approval of the previous head', () => {
    const h = harness();
    const a = h.deliver('d1', 'opened', h.pr(7, 1));
    h.approve(7, 1);
    const b = h.deliver('d2', 'synchronize', h.pr(7, 2));
    expect(h.c.getReview(a.reviewId!)!.state).toBe('superseded');
    expect(h.c.startExecution(a.reviewId!).ok).toBe(false);
    expect(h.c.getReview(b.reviewId!)).toMatchObject({ state: 'pending_approval', approval: null });
    expect(h.c.startExecution(b.reviewId!).ok).toBe(false);
    expect(h.audit.some((x) => x.action === 'approval_invalidated' && x.target.sha === sha(1))).toBe(true);
  });

  it('[AUTHZ-003] invalidates approvals even when the new head triggers no review', () => {
    const h = harness({ policy: basePolicy({ triggers: { events: ['opened'] } }) });
    const a = h.deliver('d1', 'opened', h.pr(7, 1));
    h.approve(7, 1);
    expect(h.deliver('d2', 'synchronize', h.pr(7, 2)).outcome).toBe('not_triggered');
    expect(h.c.getReview(a.reviewId!)!.state).toBe('superseded');
    expect(h.c.startExecution(a.reviewId!).ok).toBe(false);
  });

  it("[AUTHZ-004, AUDIT-002] rejects an approver below the minimum permission and audits a collaborator's denial", () => {
    const h = harness();
    h.deliver('d1', 'opened', h.pr(7, 1));
    expect(h.approve(7, 1, 'tri-tom', 'triage')).toMatchObject({ ok: false, reason: 'insufficient_permission' });
    expect(h.approve(7, 1, 'wri-wes', 'write')).toMatchObject({ ok: false, reason: 'insufficient_permission' });
    expect(h.audit.filter((a) => a.action === 'approval_denied')).toEqual([
      expect.objectContaining({ actor: { type: 'user', id: 'wri-wes' }, outcome: 'denied', reason: 'insufficient_permission', target: expect.objectContaining({ prNumber: 7, sha: sha(1) }) }),
    ]);
  });

  it("[AUDIT-007] refusals of people below write are never audited; a collaborator's are audited once per person and commit, in a bounded memory", () => {
    const h = harness({ policy: basePolicy() });
    h.deliver('d1', 'opened', h.pr(7, 1));
    const fromGitHub = { channel: 'comment', required: true } as const;
    for (let i = 0; i < 200; i++) {
      const permission = (['none', 'read', 'triage'] as const)[i % 3]!;
      expect(h.c.requestReview({ pr: h.pr(7, 1), actor: 'stranger-' + i, permission, trigger: 'command', approve: fromGitHub, deliveryId: 'out-' + i })).toMatchObject({ ok: false });
      expect(h.approve(7, 1, 'stranger-' + i, permission)).toMatchObject({ ok: false });
      expect(h.c.approve({ prNumber: 99, sha: 'nothex', actor: 'stranger-' + i, permission, channel: 'comment' })).toMatchObject({ ok: false, reason: 'pr_not_found' });
    }
    expect(h.audit.filter((a) => a.action === 'approval_denied')).toEqual([]);
    expect(h.c.snapshot().deniedAudits ?? {}).toEqual({});
    // A refused approval alone persists the memory, so a restarted coordinator does not audit it again.
    h.approve(7, 1, 'wri-wes', 'write');
    expect(h.persisted()?.deniedAudits).toEqual({ ['wri-wes:7:' + sha(1)]: expect.any(Number) });
    // A collaborator refused again and again on one commit, through every path: one record.
    for (let i = 0; i < 5; i++) {
      h.c.requestReview({ pr: h.pr(7, 1), actor: 'wri-wes', permission: 'write', trigger: 'command', approve: fromGitHub, deliveryId: 'w-' + i });
      h.approve(7, 1, 'WRI-WES', 'write');
      h.c.approve({ prNumber: 7, sha: sha(9).slice(0, 7), actor: 'wri-wes', permission: 'write', channel: 'comment' });
    }
    expect(h.audit.filter((a) => a.action === 'approval_denied')).toEqual([
      expect.objectContaining({ actor: { type: 'user', id: 'wri-wes' }, target: expect.objectContaining({ prNumber: 7, sha: sha(1) }) }),
    ]);
    // A new head is a new commit: audited once more.
    h.deliver('d2', 'synchronize', h.pr(7, 2));
    h.approve(7, 2, 'wri-wes', 'write');
    h.approve(7, 2, 'wri-wes', 'write');
    expect(h.audit.filter((a) => a.action === 'approval_denied').map((a) => a.target.sha)).toEqual([sha(1), sha(2)]);
  });

  it('[AUDIT-007] the memory of audited refusals is bounded by the delivery memory', () => {
    const h = harness();
    const c = new Coordinator(h.c.snapshot(), basePolicy(), { clock: h.clock, ids: new SequentialIds(), audit: (r) => void h.audit.push(r), deliveryMemory: 3 });
    c.handlePullRequestEvent({ deliveryId: 'd1', action: 'opened', pr: h.pr(7, 1) });
    for (let i = 0; i < 10; i++) c.approve({ prNumber: 7, sha: sha(1), actor: 'writer-' + i, permission: 'write', channel: 'comment' });
    expect(h.audit.filter((a) => a.action === 'approval_denied')).toHaveLength(10);
    expect(Object.keys(c.snapshot().deniedAudits ?? {})).toHaveLength(3);
  });

  it('[AUTHZ-004] defaults to maintain on organization repositories and admin on user-owned ones; configurable down to write', () => {
    expect(harness({ isOrgRepo: true }).c.minApproverPermission()).toBe('maintain');
    const user = harness({ isOrgRepo: false });
    expect(user.c.minApproverPermission()).toBe('admin');
    user.deliver('d1', 'opened', user.pr(7, 1));
    expect(user.approve(7, 1, 'wri-wes', 'write')).toMatchObject({ ok: false, reason: 'insufficient_permission' });
    expect(user.approve(7, 1, 'owner-olga', 'admin')).toMatchObject({ ok: true });

    const lowered = harness({ policy: basePolicy({ trust: { minApproverPermission: 'write' } }) });
    lowered.deliver('d1', 'opened', lowered.pr(7, 1));
    expect(lowered.approve(7, 1, 'wri-wes', 'write')).toMatchObject({ ok: true });
  });

  it('[AUTHZ-004] the author may approve only when the policy allows it', () => {
    const h = harness({ policy: basePolicy({ trust: { allowSelfApproval: true } }) });
    h.deliver('d1', 'opened', h.pr(7, 1, { author: 'maint-mia' }));
    expect(h.approve(7, 1, 'maint-mia', 'maintain')).toMatchObject({ ok: true });
  });

  it('[AUTHZ-005] refuses fork pull requests when the trust policy excludes them', () => {
    const h = harness({ policy: basePolicy({ trust: { forks: { allow: false, allowAuthenticatedProfiles: false } } }) });
    h.deliver('d1', 'opened', h.pr(7, 1, { isFork: true }));
    expect(h.approve(7, 1)).toMatchObject({ ok: false, reason: 'forks_not_allowed' });
    const open = harness();
    const r = open.deliver('d1', 'opened', open.pr(7, 1, { isFork: true }));
    expect(open.approve(7, 1)).toMatchObject({ ok: true });
    expect(open.c.getReview(r.reviewId!)!.isFork).toBe(true);
  });

  it('[AUTHZ-006] every channel goes through the same validation', () => {
    for (const channel of ['comment', 'check_run', 'dashboard', 'cli', 'api'] as const) {
      const h = harness();
      h.deliver('d1', 'opened', h.pr(7, 1));
      expect(h.c.approve({ prNumber: 7, sha: sha(1), actor: 'tri-tom', permission: 'triage', channel })).toMatchObject({ ok: false, reason: 'insufficient_permission' });
      expect(h.c.approve({ prNumber: 7, sha: sha(9), actor: 'maint-mia', permission: 'maintain', channel })).toMatchObject({ ok: false, reason: 'sha_mismatch' });
      expect(h.c.approve({ prNumber: 7, sha: sha(1), actor: 'maint-mia', permission: 'maintain', channel })).toMatchObject({ ok: true });
      expect(h.audit.filter((a) => a.action === 'approval_granted')).toHaveLength(1);
    }
  });

  it('[AUTHZ-007] a revoked approval sends a queued review back to pending_approval', () => {
    const h = harness();
    const r = h.deliver('d1', 'opened', h.pr(7, 1));
    h.approve(7, 1);
    expect(h.c.revoke({ reviewId: r.reviewId!, actor: 'tri-tom', permission: 'triage' })).toEqual({ ok: false, reason: 'insufficient_permission' });
    expect(h.c.revoke({ reviewId: r.reviewId!, actor: 'maint-mia', permission: 'maintain' })).toEqual({ ok: true });
    expect(h.c.getReview(r.reviewId!)!.state).toBe('pending_approval');
    expect(h.c.startExecution(r.reviewId!).ok).toBe(false);
  });

  it('[AUTHZ-007] authorization is re-checked at every checkpoint and before publication', () => {
    const { h, id } = running();
    expect(h.c.checkpoint(id)).toEqual({ action: 'continue' });
    h.c.revoke({ reviewId: id, actor: 'maint-mia', permission: 'maintain' });
    expect(h.c.checkpoint(id)).toMatchObject({ action: 'stop', state: 'cancelled' });
    expect(h.c.authorizePublication(id)).toMatchObject({ ok: false });
    expect(h.c.snapshot().publications).toEqual([]);
  });
});

describe('cancellation, supersession and publication', () => {
  it('[LIFE-006] closing the PR cancels the review; no stage starts and nothing is published as completed', () => {
    const { h, id } = running();
    h.c.stageStarted(id, 'discover_deployments');
    const closed = h.deliver('d-close', 'closed', h.pr(7, 1));
    expect(closed).toMatchObject({ outcome: 'closed', cancelled: [id] });
    expect(h.c.getReview(id)).toMatchObject({ state: 'cancelled', cancelReason: 'pr_closed' });
    expect(h.c.checkpoint(id)).toMatchObject({ action: 'stop', reason: 'pr_closed' });
    expect(h.c.stageStarted(id, 'analyze_intent')).toEqual({ run: false, reason: 'review_cancelled' });
    expect(h.c.stageFinished(id, 'discover_deployments', { status: 'succeeded' }).ok).toBe(false);
    expect(h.c.authorizePublication(id).ok).toBe(false);
    expect(h.c.complete(id).ok).toBe(false);
    expect(h.audit.some((a) => a.action === 'review_cancelled' && a.reason === 'pr_closed')).toBe(true);
  });

  it('[LIFE-006] a maintainer can cancel, and budget exhaustion stops the review as partial', () => {
    const a = running();
    expect(a.h.c.cancel({ reviewId: a.id, reason: 'manual', actor: { type: 'user', id: 'maint-mia' } })).toEqual({ ok: true });
    expect(a.h.c.checkpoint(a.id).action).toBe('stop');
    const b = running();
    b.h.c.fail(b.id, { code: 'budget_exhausted', message: 'repository budget reached', stage: 'classify' });
    expect(b.h.c.getReview(b.id)).toMatchObject({ state: 'budget_exhausted', partial: true });
    expect(b.h.c.checkpoint(b.id).action).toBe('stop');
  });

  it('[LIFE-007] publishes only for the current head of a running, authorized review', () => {
    const { h, id } = running();
    expect(h.c.authorizePublication(id)).toEqual({ ok: false, reason: 'stages_incomplete' });
    finishStages(h.c, id);
    expect(h.c.authorizePublication(id)).toEqual({ ok: true, sha: sha(1) });
    finishAfterPublication(h.c, id);
    expect(h.c.complete(id)).toEqual({ ok: true });
    expect(h.c.getReview(id)!.state).toBe('succeeded');
    expect(h.c.snapshot().publications).toEqual([expect.objectContaining({ reviewId: id, sha: sha(1), headAtPublication: sha(1) })]);
  });

  it('[LIFE-015, VISUAL-008] the verdict may go out while visual description still runs; the one edit needs it finished, the same conclusion and the current head', () => {
    const { h, id } = running();
    for (const stage of STAGES.slice(0, STAGES.indexOf('publish')))
      if (stage !== 'describe_visual') {
        h.c.stageStarted(id, stage);
        h.c.stageFinished(id, stage, { status: 'succeeded' });
      }
    h.c.stageStarted(id, 'describe_visual');
    // No edit before a verdict.
    expect(h.c.authorizePublication(id, { enrichment: true, conclusion: 'failure' })).toEqual({ ok: false, reason: 'stages_incomplete' });
    expect(h.c.authorizePublication(id, { conclusion: 'failure' })).toEqual({ ok: true, sha: sha(1) });
    // The verdict is not published again with another conclusion.
    expect(h.c.authorizePublication(id, { conclusion: 'success' })).toEqual({ ok: false, reason: 'verdict_changed' });
    // The edit waits for the descriptions.
    expect(h.c.authorizePublication(id, { enrichment: true, conclusion: 'failure' })).toEqual({ ok: false, reason: 'stages_incomplete' });
    h.c.stageFinished(id, 'describe_visual', { status: 'succeeded' });
    expect(h.c.authorizePublication(id, { enrichment: true, conclusion: 'success' })).toEqual({ ok: false, reason: 'verdict_changed' });
    expect(h.c.authorizePublication(id, { enrichment: true })).toEqual({ ok: false, reason: 'verdict_changed' });
    expect(h.c.authorizePublication(id, { enrichment: true, conclusion: 'failure' })).toEqual({ ok: true, sha: sha(1) });
    finishAfterPublication(h.c, id);
    expect(h.c.complete(id)).toEqual({ ok: true });
    expect(h.c.snapshot().publications.map((p) => [p.conclusion, p.enrichment ?? false])).toEqual([
      ['failure', false],
      ['failure', true],
    ]);
    expect(h.audit.filter((a) => a.action === 'result_published').map((a) => a.reason)).toEqual(['publication_authorized', 'enrichment_authorized']);
  });

  it('[LIFE-015] after the verdict, a push supersedes the review and the comment is not edited', () => {
    const { h, id } = running();
    finishStages(h.c, id);
    expect(h.c.authorizePublication(id, { conclusion: 'success' }).ok).toBe(true);
    h.deliver('d2', 'synchronize', h.pr(7, 2));
    expect(h.c.getReview(id)!.state).toBe('superseded');
    expect(h.c.authorizePublication(id, { enrichment: true, conclusion: 'success' })).toEqual({ ok: false, reason: 'review_superseded' });
    expect(h.c.snapshot().publications.filter((p) => p.enrichment)).toEqual([]);
  });

  it('[LIFE-015] an edit without a published verdict is refused', () => {
    const { h, id } = running();
    finishStages(h.c, id);
    expect(h.c.authorizePublication(id, { enrichment: true, conclusion: 'success' })).toEqual({ ok: false, reason: 'no_verdict' });
    expect(h.c.authorizePublication(id, { interim: true }).ok).toBe(true);
    expect(h.c.authorizePublication(id, { enrichment: true, conclusion: 'success' })).toEqual({ ok: false, reason: 'no_verdict' });
  });

  it('[LIFE-007] a result for a head that has moved is never published', () => {
    const { h, id } = running();
    h.deliver('d2', 'synchronize', h.pr(7, 2));
    expect(h.c.getReview(id)!.state).toBe('superseded');
    expect(h.c.authorizePublication(id)).toEqual({ ok: false, reason: 'review_superseded' });
    expect(h.c.complete(id).ok).toBe(false);
    expect(h.c.snapshot().publications).toEqual([]);
    expect(h.audit.some((a) => a.action === 'publication_skipped' && a.target.reviewId === id)).toBe(true);
  });

  it('[LIFE-007] cannot be completed without a publication permit', () => {
    const { h, id } = running();
    expect(h.c.complete(id)).toEqual({ ok: false, reason: 'not_published' });
    expect(h.c.getReview(id)!.state).toBe('running');
  });

  it('[LIFE-008] a completed stage is not started again, and state survives a restart', () => {
    const { h, id } = running();
    h.c.stageStarted(id, 'discover_deployments');
    h.c.stageFinished(id, 'discover_deployments', { status: 'succeeded' });
    expect(h.c.stageStarted(id, 'discover_deployments')).toEqual({ run: false, reason: 'already_completed' });

    // Restart: a new coordinator over the persisted state.
    const restored = new Coordinator(h.persisted()!, basePolicy(), { clock: h.clock, ids: new SequentialIds() });
    expect(restored.getReview(id)!.stages[0]).toMatchObject({ status: 'succeeded', attempts: 1 });
    expect(restored.stageStarted(id, 'discover_deployments')).toEqual({ run: false, reason: 'already_completed' });
    expect(restored.stageStarted(id, 'analyze_intent')).toEqual({ run: true, attempt: 1 });
  });

  it('[AUTH-002] pauses for human login and resumes, or stops', () => {
    const { h, id } = running();
    expect(h.c.awaitHumanAuth(id)).toEqual({ ok: true });
    expect(h.c.getReview(id)!.state).toBe('awaiting_human_auth');
    expect(h.c.checkpoint(id).action).toBe('stop');
    expect(h.c.resumeFromHumanAuth(id, 'maint-mia')).toEqual({ ok: true });
    expect(h.c.checkpoint(id)).toEqual({ action: 'continue' });
    h.c.awaitHumanAuth(id);
    h.c.fail(id, { code: 'human_auth_timeout', message: 'nobody completed the login', stage: 'execute_preview' });
    expect(h.c.getReview(id)!.state).toBe('failed');
  });

  it('[AUDIT-001] audits approval, execution, cancellation and publication without secrets', () => {
    const { h, id } = running();
    finishStages(h.c, id);
    h.c.authorizePublication(id);
    finishAfterPublication(h.c, id);
    h.c.complete(id);
    expect(h.audit.map((a) => a.action)).toEqual(['approval_granted', 'execution_started', 'result_published', 'execution_completed']);
    for (const a of h.audit) expect(a.target).toMatchObject({ repository: 'acme/shop', prNumber: 7, sha: sha(1) });
  });
});

describe('approval by trust policy (AUTHZ-009)', () => {
  const trusted = (trust: NonNullable<Parameters<typeof basePolicy>[0]>['trust'] = { autoApproveAuthors: 'write' }) => harness({ policy: basePolicy({ trust }) });
  const open = (
    h: ReturnType<typeof harness>,
    id: string,
    action: 'opened' | 'reopened' | 'ready_for_review' | 'synchronize',
    headN: number,
    permission: Parameters<typeof h.c.approve>[0]['permission'] | null,
    over: { isFork?: boolean; isDraft?: boolean; login?: string; sender?: { login: string; permission: Parameters<typeof h.c.approve>[0]['permission'] | null } | null } = {},
  ) =>
    h.c.handlePullRequestEvent({
      deliveryId: id,
      action,
      pr: h.pr(7, headN, { author: 'dev-ada', isFork: over.isFork ?? false, isDraft: over.isDraft ?? false }),
      author: { login: over.login ?? 'dev-ada', permission },
      // By default the author is also the sender (they opened the pull request, or pushed the head).
      ...(over.sender === null ? {} : { sender: over.sender ?? { login: 'dev-ada', permission } }),
    });

  it("[AUTHZ-009] the maintainer's own pull request is approved by policy for its head SHA and audited with author, permission and SHA", () => {
    const h = trusted();
    const r = open(h, 'd1', 'opened', 1, 'admin');
    expect(r).toMatchObject({ outcome: 'created', approvedByPolicy: true });
    expect(h.c.getReview(r.reviewId!)).toMatchObject({ state: 'queued', approval: { headSha: sha(1), approver: 'dev-ada', permission: 'admin', channel: 'policy', revokedAt: null } });
    expect(h.audit.at(-1)).toMatchObject({
      actor: { type: 'system', id: 'trust_policy' },
      action: 'approval_granted',
      outcome: 'success',
      target: { repository: 'acme/shop', prNumber: 7, sha: sha(1), reviewId: r.reviewId },
      reason: 'policy:autoApproveAuthors=write;author=dev-ada;permission=admin;sender=dev-ada;senderPermission=admin',
    });
    expect(h.c.startExecution(r.reviewId!)).toEqual({ ok: true });
  });

  it('[AUTHZ-009, AUTHZ-003] a new commit is approved again on its own permission read; the old approval never carries over', () => {
    const h = trusted();
    const a = open(h, 'd1', 'opened', 1, 'write');
    const b = open(h, 'd2', 'synchronize', 2, 'write');
    expect(b).toMatchObject({ outcome: 'created', approvedByPolicy: true, superseded: [a.reviewId] });
    expect(h.c.getReview(a.reviewId!)!.state).toBe('superseded');
    expect(h.c.startExecution(a.reviewId!).ok).toBe(false);
    expect(h.c.getReview(b.reviewId!)!.approval).toMatchObject({ headSha: sha(2), channel: 'policy' });
    // The same head delivered again is the existing review; nothing is approved twice.
    expect(open(h, 'd3', 'synchronize', 2, 'write')).toMatchObject({ outcome: 'existing' });
    expect(h.audit.filter((x) => x.action === 'approval_granted').map((x) => x.target.sha)).toEqual([sha(1), sha(2)]);
  });

  it('[AUTHZ-009, AUTHZ-001] a pull request from a fork waits for a maintainer, whatever its author holds', () => {
    const h = trusted({ autoApproveAuthors: 'write' });
    const r = open(h, 'd1', 'opened', 1, 'admin', { isFork: true });
    expect(r.approvedByPolicy).toBeUndefined();
    expect(h.c.getReview(r.reviewId!)).toMatchObject({ state: 'pending_approval', approval: null });
    expect(h.audit.some((x) => x.action === 'approval_granted')).toBe(false);
  });

  it('[AUTHZ-009] a permission below the setting, unreadable, or read for someone else leaves the review waiting', () => {
    for (const [permission, login, n] of [
      ['read', 'dev-ada', 1],
      ['write', 'dev-ada', 2],
      [null, 'dev-ada', 3],
      ['admin', 'someone-else', 4],
    ] as const) {
      const h = trusted({ autoApproveAuthors: 'maintain' });
      // A push, which the maintain setting may approve: what refuses here is the permission.
      const r = open(h, 'd' + n, 'synchronize', n, permission, { login });
      expect(r.approvedByPolicy, String(permission) + ' ' + login).toBeUndefined();
      expect(h.c.getReview(r.reviewId!)!.state).toBe('pending_approval');
    }
    // Permission lost between commits: the next head waits.
    const h = trusted();
    open(h, 'd1', 'opened', 1, 'write');
    const next = open(h, 'd2', 'synchronize', 2, 'read');
    expect(h.c.getReview(next.reviewId!)).toMatchObject({ state: 'pending_approval', approval: null });
  });

  it("[AUTHZ-009] a push by someone below the setting to a maintainer's branch waits, as does a sender whose permission is unreadable or not read", () => {
    for (const [sender, n] of [
      [{ login: 'intern-ivo', permission: 'write' }, 1],
      [{ login: 'intern-ivo', permission: 'read' }, 2],
      [{ login: 'intern-ivo', permission: null }, 3],
      [{ login: '', permission: 'admin' }, 4],
      [null, 5],
    ] as const) {
      const h = trusted({ autoApproveAuthors: 'maintain' });
      // The author holds admin; the person who pushed this head does not meet the setting (or is unknown).
      const r = open(h, 'd' + n, 'synchronize', n, 'admin', { sender });
      expect(r.approvedByPolicy, JSON.stringify(sender)).toBeUndefined();
      expect(h.c.getReview(r.reviewId!)!.state).toBe('pending_approval');
      expect(h.audit.some((x) => x.action === 'approval_granted')).toBe(false);
    }
    // The maintainer's own push is approved; a collaborator's push to the same branch afterwards waits.
    const h = trusted({ autoApproveAuthors: 'maintain' });
    expect(open(h, 'd1', 'synchronize', 1, 'admin')).toMatchObject({ approvedByPolicy: true });
    const pushed = open(h, 'd2', 'synchronize', 2, 'admin', { sender: { login: 'intern-ivo', permission: 'write' } });
    expect(pushed.approvedByPolicy).toBeUndefined();
    expect(h.c.getReview(pushed.reviewId!)).toMatchObject({ state: 'pending_approval', approval: null });
    // A maintainer pushing to that branch meets the setting: approved for that head.
    const byMaintainer = open(h, 'd3', 'synchronize', 3, 'admin', { sender: { login: 'maint-mia', permission: 'maintain' } });
    expect(byMaintainer).toMatchObject({ approvedByPolicy: true });
    expect(h.audit.at(-1)!.reason).toBe('policy:autoApproveAuthors=maintain;author=dev-ada;permission=admin;sender=maint-mia;senderPermission=maintain');
  });

  it('[AUTHZ-009] under maintain or admin only a push is approved by policy: opened, reopened and ready_for_review wait, whoever sent them', () => {
    for (const min of ['maintain', 'admin'] as const) {
      for (const [action, n] of [
        ['opened', 1],
        ['reopened', 2],
        ['ready_for_review', 3],
      ] as const) {
        const h = trusted({ autoApproveAuthors: min });
        // Author and sender both hold admin; the head may still have been pushed by someone with write.
        const r = open(h, 'd' + n, action, n, 'admin');
        expect(r.outcome, min + ' ' + action).toBe('created');
        expect(r.approvedByPolicy, min + ' ' + action).toBeUndefined();
        expect(h.c.getReview(r.reviewId!)).toMatchObject({ state: 'pending_approval', approval: null });
        expect(h.audit.some((x) => x.action === 'approval_granted')).toBe(false);
      }
      // A push by an admin to the admin's branch is approved: the sender of a push is its writer.
      const h = trusted({ autoApproveAuthors: min });
      expect(open(h, 'd9', 'synchronize', 9, 'admin')).toMatchObject({ outcome: 'created', approvedByPolicy: true });
    }
    // Under write every one of these is approved: whoever pushed a same-repository head holds write.
    for (const [action, n] of [
      ['opened', 1],
      ['reopened', 2],
      ['ready_for_review', 3],
      ['synchronize', 4],
    ] as const) {
      expect(open(trusted({ autoApproveAuthors: 'write' }), 'd' + n, action, n, 'write'), action).toMatchObject({ approvedByPolicy: true });
    }
  });

  it('[AUTHZ-009] a draft pushed by a collaborator, then marked ready for review by a maintainer, waits under maintain', () => {
    const h = trusted({ autoApproveAuthors: 'maintain' });
    // The maintainer opens a draft: no review (drafts are not reviewed).
    expect(open(h, 'd1', 'opened', 1, 'admin', { isDraft: true })).toMatchObject({ outcome: 'not_triggered' });
    // A collaborator with write pushes to the draft's branch: still a draft, no review.
    expect(open(h, 'd2', 'synchronize', 2, 'admin', { isDraft: true, sender: { login: 'intern-ivo', permission: 'write' } })).toMatchObject({ outcome: 'not_triggered' });
    // The maintainer clicks Ready for review: the sender is the maintainer, but the head is the collaborator's.
    const ready = open(h, 'd3', 'ready_for_review', 2, 'admin', { sender: { login: 'maint-mia', permission: 'admin' } });
    expect(ready.outcome).toBe('created');
    expect(ready.approvedByPolicy).toBeUndefined();
    expect(h.c.getReview(ready.reviewId!)).toMatchObject({ state: 'pending_approval', approval: null });
    expect(h.audit.some((x) => x.action === 'approval_granted')).toBe(false);
    // A maintainer approves exactly that head as usual.
    expect(h.c.approve({ prNumber: 7, sha: sha(2), actor: 'maint-mia', permission: 'admin', channel: 'comment' }).ok).toBe(true);
  });

  it('[AUTHZ-009, AUTHZ-001] without the setting nothing is approved by policy, and no channel can claim the policy', () => {
    const h = harness();
    const r = open(h, 'd1', 'opened', 1, 'admin');
    expect(h.c.getReview(r.reviewId!)!.state).toBe('pending_approval');
    const forged = h.c.approve({ prNumber: 7, sha: sha(1), actor: 'maint-mia', permission: 'admin', channel: 'policy' as never });
    expect(forged.ok).toBe(false);
    expect(h.c.getReview(r.reviewId!)!.state).toBe('pending_approval');
  });
});
