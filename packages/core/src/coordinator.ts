import { permissionAtLeast, type Approval, type ErrorCode, type Permission, type RepoConfig, type Review, type ReviewState, type StageName } from '@yomorai/schemas';
import { afterPublication, canTransition, initialStages, isTerminal, LIVE_STATES } from './lifecycle.ts';
import { iso, newTraceId, type AuditSink, type Clock, type IdGenerator } from './ports.ts';
import { evaluateTrigger } from './triggers.ts';

/**
 * The review coordinator: the single writer of review state, approvals and
 * publication decisions for one repository.
 *
 * Every method is synchronous and runs to completion, so a host that calls it
 * from one place at a time (a Durable Object, or the CLI process) gets atomic
 * transitions without locks. That property is what the formal models assume:
 *
 *   formal/approval   AUTHZ-001..004, AUTHZ-007, AUTHZ-009, AUTHZ-010
 *   formal/execution  LIFE-001, LIFE-002, LIFE-004..LIFE-008
 *
 * verification/model-based drives this class and the models side by side.
 */

export interface PullRequestSnapshot {
  number: number;
  headSha: string;
  baseSha: string;
  baseRef: string;
  author: string;
  /** DASH-011: the title, when the source of the snapshot carries it; kept on the review for lists. */
  title?: string;
  isFork: boolean;
  isDraft: boolean;
  labels: string[];
  /**
   * Orders events for one pull request (GitHub's `updated_at` in milliseconds).
   * An event with a lower value than one already accepted is stale.
   */
  seq: number;
}

export interface PullRequestEvent {
  deliveryId: string;
  action: 'opened' | 'reopened' | 'ready_for_review' | 'synchronize' | 'closed' | 'edited' | 'labeled' | 'unlabeled' | 'converted_to_draft';
  pr: PullRequestSnapshot;
  changedPaths?: string[];
  /**
   * AUTHZ-009: the author's repository permission, read live from GitHub by the caller for this delivery's head.
   * `permission: null` when it could not be read. Absent when it was not read; then nothing is approved by policy.
   */
  author?: { login: string; permission: Permission | null };
  /**
   * AUTHZ-009: who caused this delivery (the event's sender: the pusher of a `synchronize`), with their
   * repository permission read live for it; `permission: null` when it could not be read. Absent: nothing is
   * approved by policy. Someone below the setting can push to a maintainer's branch.
   */
  sender?: { login: string; permission: Permission | null };
}

/**
 * AUTHZ-009: whether a review created by a delivery of this action may be approved by the trust policy at the
 * setting `min`. The sender is the pusher only for `synchronize`; on `opened`, `reopened` and `ready_for_review`
 * the sender is whoever opened or flipped the pull request, and the head may have been pushed earlier by someone
 * else. Anyone who can push to a branch of this repository holds write, so under `write` the head's writer
 * always meets the setting; under `maintain` or `admin` only a push, whose sender is checked, may be approved.
 */
export function policyMayApprove(min: Permission, action: PullRequestEvent['action']): boolean {
  if (action === 'synchronize') return true;
  return min === 'write' && (action === 'opened' || action === 'reopened' || action === 'ready_for_review');
}

export interface PrState extends PullRequestSnapshot {
  open: boolean;
}

export interface CoordinatorState {
  repository: string;
  isOrgRepo: boolean;
  prs: Record<string, PrState>;
  reviews: Record<string, Review>;
  /**
   * `${prNumber}:${headSha}` -> the newest review of that target, the current one (LIFE-001/004). A target has
   * more than one review only after a re-run of a finished one (LIFE-019); the earlier ones stay in `reviews`.
   */
  byTarget: Record<string, string>;
  /** Delivery ids already processed, with the outcome returned for them (and the review, for a request). */
  deliveries: Record<string, { at: number; outcome: string; reviewId?: string }>;
  /**
   * AUDIT-007: `${actor}:${prNumber}:${headSha}` -> when a refusal of that person for that commit was audited, so
   * it is audited once. Bounded like `deliveries`; absent in state persisted before it existed.
   */
  deniedAudits?: Record<string, number>;
  /** History of publication permits: the SHA published and the PR head at that moment. */
  /** `conclusion`: the verdict a final publication carried; `enrichment`: the comment edit after it (LIFE-015). */
  publications: { reviewId: string; sha: string; headAtPublication: string; at: string; interim?: boolean; enrichment?: boolean; conclusion?: 'success' | 'failure' | 'neutral' }[];
  /** Transitions that were refused (LIFE-002). */
  rejectedTransitions: { reviewId: string; from: ReviewState; to: ReviewState; at: string; why: string }[];
}

export type Policy = Pick<RepoConfig, 'triggers' | 'trust'>;

export type DeliveryOutcome = 'duplicate' | 'stale' | 'created' | 'existing' | 'not_triggered' | 'closed' | 'ignored';

export interface DeliveryResult {
  outcome: DeliveryOutcome;
  reviewId: string | null;
  superseded: string[];
  cancelled: string[];
  reason?: string;
  /** AUTHZ-009: the created review was approved by the trust policy and is `queued`; the caller starts it. */
  approvedByPolicy?: boolean;
}

export type ApprovalDenial =
  | 'pr_not_found'
  | 'pr_closed'
  | 'sha_too_short'
  | 'sha_mismatch'
  | 'insufficient_permission'
  | 'self_approval_not_allowed'
  | 'forks_not_allowed'
  | 'already_approved'
  | 'review_finished';

export type ApproveResult = { ok: true; reviewId: string; approval: Approval } | { ok: false; reason: ApprovalDenial; message: string };

/** A person's request for a review of the pull request's current head (LIFE-010, LIFE-019, AUTHZ-010). */
export interface RequestReviewInput {
  pr: PullRequestSnapshot;
  actor: string;
  /** The requester's live repository permission. */
  permission: Permission;
  trigger: Review['trigger'];
  /**
   * LIFE-004: the id of the delivery (or request) that asks. A second request with the same id changes nothing
   * and is answered `duplicate`, with the review the first one returned.
   */
  deliveryId?: string;
  /**
   * AUTHZ-010: the request is also an approval of the exact head through `channel` when the requester may approve
   * it (the approver threshold, self-approval and fork rules of `approve`). `required`: a requester who may not
   * approve is refused and nothing is created (the comment command and the check-run buttons); otherwise the review
   * waits for a maintainer (the dashboard and the API).
   */
  approve?: { channel: ApprovalChannel; required: boolean };
}

export type RequestReviewResult =
  | {
      ok: true;
      reviewId: string;
      /** A review was created by this request: the first of the head, or a re-run (`rerun`). */
      created: boolean;
      /** LIFE-019: the head's newest review had finished, and this request created another one for the same commit. */
      rerun: boolean;
      /** LIFE-019: the finished review this request re-ran, kept as history. */
      rerunOf?: string;
      /** AUTHZ-010: this request approved the review; it is `queued` and the caller starts it. */
      approved: boolean;
      state: ReviewState;
      /** Why the review waits for approval, when the request asked to approve and could not. */
      waiting?: { reason: ApprovalDenial; message: string };
      /** LIFE-004: the same delivery was handled before; nothing changed. */
      duplicate?: boolean;
    }
  | { ok: false; reason: string; message?: string; duplicate?: boolean };

/** The channels a person approves through. `policy` is granted only by the coordinator itself (AUTHZ-009). */
export type ApprovalChannel = Exclude<Approval['channel'], 'policy'>;

export type Checkpoint = { action: 'continue' } | { action: 'stop'; reason: string; state: ReviewState };

export type OpResult = { ok: true } | { ok: false; reason: string };

export interface CoordinatorOptions {
  clock: Clock;
  ids: IdGenerator;
  audit?: AuditSink;
  /** Called after every state change, with nothing else running, so a host can persist. */
  onChange?: (state: CoordinatorState) => void;
  configVersion?: string;
  /** Maximum number of delivery ids remembered for deduplication. */
  deliveryMemory?: number;
}

export const emptyState = (repository: string, isOrgRepo: boolean): CoordinatorState => ({
  repository,
  isOrgRepo,
  prs: {},
  reviews: {},
  byTarget: {},
  deliveries: {},
  publications: [],
  rejectedTransitions: [],
});

/** What a publication is (LIFE-007, PERF-006, LIFE-015). */
export interface PublicationPermitOptions {
  /** Results so far while performance is measured; no conclusion. */
  interim?: boolean;
  /** The one comment edit after the verdict that adds visual descriptions. */
  enrichment?: boolean;
  /** The conclusion published (a verdict) or carried (an edit). */
  conclusion?: 'success' | 'failure' | 'neutral';
}

export class Coordinator {
  private state: CoordinatorState;
  private policy: Policy;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly audit: AuditSink;
  private readonly onChange: (state: CoordinatorState) => void;
  private configVersion: string;
  private readonly deliveryMemory: number;

  constructor(state: CoordinatorState, policy: Policy, opts: CoordinatorOptions) {
    this.state = state;
    this.policy = policy;
    this.clock = opts.clock;
    this.ids = opts.ids;
    this.audit = opts.audit ?? (() => {});
    this.onChange = opts.onChange ?? (() => {});
    this.configVersion = opts.configVersion ?? 'unversioned';
    this.deliveryMemory = opts.deliveryMemory ?? 5000;
  }

  /* --------------------------------------------------------------- reads */

  snapshot(): CoordinatorState {
    return structuredClone(this.state);
  }

  getReview(reviewId: string): Review | null {
    const r = this.state.reviews[reviewId];
    return r ? structuredClone(r) : null;
  }

  listReviews(prNumber?: number): Review[] {
    return Object.values(this.state.reviews)
      .filter((r) => prNumber === undefined || r.target.prNumber === prNumber)
      .map((r) => structuredClone(r));
  }

  getPr(prNumber: number): PrState | null {
    const pr = this.state.prs[String(prNumber)];
    return pr ? { ...pr } : null;
  }

  /** The review for the pull request's current head, if any. */
  currentReview(prNumber: number): Review | null {
    const pr = this.state.prs[String(prNumber)];
    if (!pr) return null;
    const id = this.state.byTarget[targetKey(prNumber, pr.headSha)];
    return id ? this.getReview(id) : null;
  }

  setPolicy(policy: Policy, configVersion: string): void {
    this.policy = policy;
    this.configVersion = configVersion;
  }

  /** AUTHZ-004: default minimum is `maintain` on organization repositories, `admin` on user-owned ones. */
  minApproverPermission(): Permission {
    return this.policy.trust.minApproverPermission ?? (this.state.isOrgRepo ? 'maintain' : 'admin');
  }

  /* ----------------------------------------------------------- deliveries */

  /**
   * LIFE-004: handle a pull-request webhook. The caller has already verified
   * the delivery's signature (LIFE-009).
   */
  handlePullRequestEvent(event: PullRequestEvent): DeliveryResult {
    const seen = this.state.deliveries[event.deliveryId];
    if (seen) return { outcome: 'duplicate', reviewId: null, superseded: [], cancelled: [] };

    const result = this.applyPullRequestEvent(event);
    this.state.deliveries[event.deliveryId] = { at: this.clock.now(), outcome: result.outcome };
    this.pruneDeliveries();
    this.changed();
    return result;
  }

  private applyPullRequestEvent(event: PullRequestEvent): DeliveryResult {
    const key = String(event.pr.number);
    const known = this.state.prs[key];
    const none = { reviewId: null, superseded: [], cancelled: [] };

    // Out-of-order delivery: a newer event for this pull request was already accepted.
    if (known && event.pr.seq < known.seq) return { outcome: 'stale', ...none, reason: 'older_than_known_head' };
    this.retitle(event.pr);

    if (event.action === 'closed') {
      this.state.prs[key] = { ...(known ?? event.pr), ...event.pr, open: false };
      const cancelled = this.liveReviews(event.pr.number).map((r) => {
        this.cancelInternal(r, 'pr_closed', { type: 'github_app', id: 'webhook' });
        return r.id;
      });
      return { outcome: 'closed', reviewId: null, superseded: [], cancelled };
    }

    const headChanged = !known || known.headSha !== event.pr.headSha;
    this.state.prs[key] = { ...event.pr, open: true };

    // AUTHZ-003 / LIFE-001: a new head supersedes every live review of an older head,
    // and with them their approvals. This happens whether or not a new review is triggered.
    const superseded: string[] = [];
    if (headChanged) {
      for (const r of this.liveReviews(event.pr.number)) {
        if (r.target.headSha === event.pr.headSha) continue;
        this.supersede(r);
        superseded.push(r.id);
      }
    }

    const existingId = this.state.byTarget[targetKey(event.pr.number, event.pr.headSha)];
    if (existingId) return { outcome: 'existing', reviewId: existingId, superseded, cancelled: [] };

    const decision = evaluateTrigger(this.policy.triggers, {
      action: event.action,
      baseRef: event.pr.baseRef,
      isDraft: event.pr.isDraft,
      labels: event.pr.labels,
      changedPaths: event.changedPaths,
    });
    if (!decision.create) return { outcome: 'not_triggered', reviewId: null, superseded, cancelled: [], reason: decision.reason };

    const review = this.createReview(event.pr, 'pull_request');
    for (const id of superseded) this.state.reviews[id]!.supersededBy = review.id;
    const approvedByPolicy = this.approveByPolicy(review, event);
    return { outcome: 'created', reviewId: review.id, superseded, cancelled: [], ...(approvedByPolicy ? { approvedByPolicy } : {}) };
  }

  /**
   * AUTHZ-009: approve a newly created review by the trust policy, if and only if `trust.autoApproveAuthors` is
   * set, the head branch is in this repository, the permissions of both the author and the delivery's
   * sender (who opened the pull request or pushed the head), read live for this delivery's head, meet it, and
   * the delivery is one whose head's writer meets it too: any policy action under `write`, only a push
   * (`synchronize`, sent by the pusher) under `maintain` or `admin` (policyMayApprove). The approval names the author, the permission and the head SHA, so like any approval it is
   * invalidated by the next push (AUTHZ-003) and re-validated before execution (AUTHZ-007).
   */
  private approveByPolicy(review: Review, event: PullRequestEvent): boolean {
    const min = this.policy.trust.autoApproveAuthors;
    if (!min) return false;
    // Only the deliveries whose head's writer is known to meet the setting (see policyMayApprove).
    if (!policyMayApprove(min, event.action)) return false;
    const pr = event.pr;
    // Never a fork: its author's permission says nothing about the code on the fork's branch.
    if (pr.isFork || review.isFork) return false;
    // The permission must be the author's, read for this event; an unreadable one is never a grant.
    const author = event.author;
    if (!author || author.login !== pr.author || author.permission === null) return false;
    if (!permissionAtLeast(author.permission, min)) return false;
    // The person who brought this head (a push to the author's branch) must meet the setting too; unreadable waits.
    const sender = event.sender;
    if (!sender || sender.login === '' || sender.permission === null || !permissionAtLeast(sender.permission, min)) return false;
    if (review.state !== 'pending_approval' || review.target.headSha !== pr.headSha) return false;
    const approval: Approval = {
      id: this.ids.next('apr'),
      headSha: pr.headSha,
      approver: pr.author,
      permission: author.permission,
      channel: 'policy',
      approvedAt: iso(this.clock.now()),
      revokedAt: null,
    };
    review.approval = approval;
    this.transition(review, 'queued', 'approved_by_policy');
    this.audit({
      actor: { type: 'system', id: 'trust_policy' },
      action: 'approval_granted',
      target: { repository: this.state.repository, prNumber: pr.number, sha: pr.headSha, reviewId: review.id },
      outcome: 'success',
      reason: 'policy:autoApproveAuthors=' + min + ';author=' + pr.author + ';permission=' + author.permission + ';sender=' + sender.login + ';senderPermission=' + sender.permission,
    });
    return true;
  }

  /**
   * LIFE-010, LIFE-019, AUTHZ-010: a person asks for a review of the pull request's current head (`/yomorai review`,
   * a check-run button or GitHub's Re-run, the dashboard, the CLI, MCP, the API).
   *
   * - A live review of the head (waiting, queued, running) is returned; no second one is created. A waiting one is
   *   approved by the request when the requester may approve it.
   * - The head's newest review has finished (any terminal state): a new review of the same target is created, the
   *   finished one kept as history. `byTarget` then names the new one, the current review of that target.
   * - With `approve`, the request is an approval of the exact head through the same validator as `approve`.
   */
  requestReview(input: RequestReviewInput): RequestReviewResult {
    if (input.deliveryId !== undefined) {
      const seen = this.state.deliveries[input.deliveryId];
      if (seen) {
        const review = seen.reviewId ? this.state.reviews[seen.reviewId] : undefined;
        return review ? { ok: true, reviewId: review.id, created: false, rerun: false, approved: false, state: review.state, duplicate: true } : { ok: false, reason: 'duplicate', duplicate: true };
      }
    }
    const result = this.applyRequest(input);
    if (input.deliveryId !== undefined) {
      this.state.deliveries[input.deliveryId] = {
        at: this.clock.now(),
        outcome: result.ok ? (result.created ? 'created' : 'existing') : 'denied:' + result.reason,
        ...(result.ok ? { reviewId: result.reviewId } : {}),
      };
      this.pruneDeliveries();
    }
    this.changed();
    return result;
  }

  private applyRequest(input: RequestReviewInput): RequestReviewResult {
    const key = String(input.pr.number);
    const known = this.state.prs[key];
    if (known && input.pr.seq < known.seq) return { ok: false, reason: 'stale' };
    if (known && !known.open) return { ok: false, reason: 'pr_closed' };
    const denial = input.approve ? this.approvalDenial(input.pr, input.actor, input.permission) : null;
    if (input.approve?.required && denial) {
      // Nothing is created for a requester who may not approve through this channel; the refusal is audited once
      // per person and commit, and only for a collaborator (AUDIT-007).
      this.auditDenial(input.actor, input.permission, input.pr.number, input.pr.headSha, denial.reason + ';request:' + input.approve.channel);
      return { ok: false, reason: denial.reason, message: denial.message };
    }
    if (!permissionAtLeast(input.permission, 'write')) return { ok: false, reason: 'insufficient_permission', message: 'Requesting a review needs write permission on this repository.' };
    // AUTHZ-005, AUTHZ-010: a fork's pull request in a repository that excludes forks could never be approved; no
    // waiting review is created for it.
    if (input.pr.isFork && !this.policy.trust.forks.allow) return { ok: false, reason: 'forks_not_allowed', message: 'This repository does not run reviews for pull requests from forks.' };
    if (!known || known.headSha !== input.pr.headSha) {
      for (const r of this.liveReviews(input.pr.number)) if (r.target.headSha !== input.pr.headSha) this.supersede(r);
    }
    this.state.prs[key] = { ...input.pr, open: true };
    const pr = this.state.prs[key]!;
    const existing = this.reviewFor(pr.number, pr.headSha);
    const grant = input.approve && !denial ? input.approve.channel : null;
    const waiting = denial ? { waiting: denial } : {};
    if (existing && !isTerminal(existing.state)) {
      // One live review per target (LIFE-001/004): a second click, command or button finds the first one's review.
      const approved = existing.state === 'pending_approval' && grant !== null;
      if (approved) this.grantApproval(existing, input.actor, input.permission, grant, 'request');
      return { ok: true, reviewId: existing.id, created: false, rerun: false, approved, state: existing.state, ...(existing.state === 'pending_approval' ? waiting : {}) };
    }
    const rerun = existing !== undefined;
    const review = this.createReview(pr, rerun ? 'rerun' : input.trigger);
    if (rerun) {
      this.audit({
        actor: { type: 'user', id: input.actor },
        action: 'review_rerun',
        target: { repository: this.state.repository, prNumber: pr.number, sha: pr.headSha, reviewId: review.id },
        outcome: 'success',
        reason: 'rerun_of:' + existing.id + ';was:' + existing.state,
      });
    }
    if (grant) this.grantApproval(review, input.actor, input.permission, grant, rerun ? 'rerun' : 'request');
    return { ok: true, reviewId: review.id, created: true, rerun, ...(rerun ? { rerunOf: existing.id } : {}), approved: grant !== null, state: review.state, ...(grant ? {} : waiting) };
  }

  /**
   * AUTHZ-004..006: why `actor`, with this live permission, may not approve the head of `pr`, or null when they
   * may. The one rule behind `approve` and an approving request.
   */
  private approvalDenial(pr: Pick<PullRequestSnapshot, 'isFork' | 'author' | 'headSha'>, actor: string, permission: Permission): { reason: ApprovalDenial; message: string } | null {
    if (pr.isFork && !this.policy.trust.forks.allow) return { reason: 'forks_not_allowed', message: 'This repository does not run reviews for pull requests from forks.' };
    const min = this.minApproverPermission();
    if (!permissionAtLeast(permission, min)) return { reason: 'insufficient_permission', message: 'Approving a review needs ' + min + ' permission; ' + actor + ' has ' + permission + '.' };
    if (actor === pr.author && !this.policy.trust.allowSelfApproval)
      return { reason: 'self_approval_not_allowed', message: 'Authors cannot approve reviews of their own pull requests in this repository.' };
    return null;
  }

  /**
   * AUDIT-007: audit a refused approval or request. Anyone can comment or press a button on a public repository,
   * so a refusal of someone below `write` is not audited (the host logs it, bounded); a collaborator's refusal is
   * audited once per person and commit, remembered in a memory bounded like the delivery memory. True when it
   * wrote a record (the memory changed).
   */
  private auditDenial(actor: string, permission: Permission, prNumber: number, sha: string, reason: string): boolean {
    if (!permissionAtLeast(permission, 'write')) return false;
    const memory = (this.state.deniedAudits ??= {});
    const key = actor.toLowerCase() + ':' + prNumber + ':' + sha;
    if (memory[key] !== undefined) return false;
    this.audit({
      actor: { type: 'user', id: actor },
      action: 'approval_denied',
      target: { repository: this.state.repository, prNumber, sha },
      outcome: 'denied',
      reason,
    });
    memory[key] = this.clock.now();
    const keys = Object.keys(memory);
    if (keys.length > this.deliveryMemory) {
      keys.sort((a, b) => memory[a]! - memory[b]!);
      for (const k of keys.slice(0, keys.length - this.deliveryMemory)) delete memory[k];
    }
    return true;
  }

  /** Record a person's approval of the review's own head and queue it; audited like every approval. */
  private grantApproval(review: Review, actor: string, permission: Permission, channel: ApprovalChannel, how: 'approve' | 'request' | 'rerun'): Approval {
    const approval: Approval = {
      id: this.ids.next('apr'),
      headSha: review.target.headSha,
      approver: actor,
      permission,
      channel,
      approvedAt: iso(this.clock.now()),
      revokedAt: null,
    };
    review.approval = approval;
    this.transition(review, 'queued', how === 'approve' ? 'approved' : 'approved_by_request');
    this.audit({
      actor: { type: 'user', id: actor },
      action: 'approval_granted',
      target: { repository: this.state.repository, prNumber: review.target.prNumber, sha: review.target.headSha, reviewId: review.id },
      outcome: 'success',
      reason: 'channel:' + channel + (how === 'approve' ? '' : ';' + how),
    });
    return approval;
  }

  /**
   * DASH-011: a title read from GitHub for a pull request whose reviews were stored without one (before titles
   * were kept). Fills in only the reviews that have no title; an event's title stays authoritative. Returns how
   * many reviews it changed.
   */
  backfillTitle(prNumber: number, title: string): number {
    if (!title) return 0;
    let changed = 0;
    for (const review of Object.values(this.state.reviews)) {
      if (review.target.prNumber === prNumber && !review.prTitle) {
        review.prTitle = title;
        changed++;
      }
    }
    if (changed > 0) this.changed();
    return changed;
  }

  /** DASH-011: a newer event's title replaces the one kept on the pull request's reviews (a renamed pull request). */
  private retitle(pr: PullRequestSnapshot): void {
    if (!pr.title) return;
    for (const review of Object.values(this.state.reviews)) {
      if (review.target.prNumber === pr.number && review.prTitle !== pr.title) review.prTitle = pr.title;
    }
  }

  private createReview(pr: PullRequestSnapshot, trigger: Review['trigger']): Review {
    const now = iso(this.clock.now());
    const review: Review = {
      id: this.ids.next('rev'),
      target: { repository: this.state.repository, prNumber: pr.number, baseSha: pr.baseSha, headSha: pr.headSha },
      state: 'pending_approval',
      trigger,
      createdAt: now,
      updatedAt: now,
      stages: initialStages(),
      approval: null,
      supersededBy: null,
      cancelReason: null,
      failure: null,
      configVersion: this.configVersion,
      traceId: newTraceId(),
      isFork: pr.isFork,
      author: pr.author,
      partial: false,
      ...(pr.title ? { prTitle: pr.title } : {}),
    };
    this.state.reviews[review.id] = review;
    this.state.byTarget[targetKey(pr.number, pr.headSha)] = review.id;
    return review;
  }

  /* ------------------------------------------------------------- approval */

  /**
   * AUTHZ-001..006: the one validator behind every approval channel.
   * `permission` is the approver's live repository permission, fetched by the caller at this moment.
   */
  approve(input: { prNumber: number; sha: string; actor: string; permission: Permission; channel: ApprovalChannel }): ApproveResult {
    const deny = (reason: ApprovalDenial, message: string, sha?: string): ApproveResult => {
      // AUDIT-007: once per person and commit, and only for a collaborator; the head when the pull request is known.
      const known = this.state.prs[String(input.prNumber)];
      if (this.auditDenial(input.actor, input.permission, input.prNumber, sha ?? known?.headSha ?? input.sha, reason)) this.changed();
      return { ok: false, reason, message };
    };

    // AUTHZ-009: an approval by policy is granted only by `approveByPolicy`, never through a channel.
    if ((input.channel as Approval['channel']) === 'policy') return deny('insufficient_permission', 'An approval by policy cannot be requested.');
    const pr = this.state.prs[String(input.prNumber)];
    if (!pr) return deny('pr_not_found', 'No pull request #' + input.prNumber + ' is known for this repository.');
    if (!pr.open) return deny('pr_closed', 'Pull request #' + input.prNumber + ' is closed.');

    // AUTHZ-002: the approval must name the current head. A prefix is accepted only against that head.
    const sha = input.sha.trim().toLowerCase();
    if (!/^[0-9a-f]{7,40}$/.test(sha)) return deny('sha_too_short', 'Name the commit to approve with at least 7 hexadecimal characters.');
    if (!pr.headSha.startsWith(sha)) {
      return deny('sha_mismatch', 'Approval names ' + sha + ' but the pull request head is ' + pr.headSha + '. Approve the current head instead.');
    }

    const denial = this.approvalDenial(pr, input.actor, input.permission);
    if (denial) return deny(denial.reason, denial.message, pr.headSha);

    let review = this.reviewFor(pr.number, pr.headSha);
    if (review && isTerminal(review.state)) return deny('review_finished', 'The review of ' + pr.headSha + ' has already finished (' + review.state + ').', pr.headSha);
    if (review && review.state !== 'pending_approval') return deny('already_approved', 'The review of ' + pr.headSha + ' is already approved.', pr.headSha);
    if (!review) review = this.createReview(pr, 'command');

    const approval = this.grantApproval(review, input.actor, input.permission, input.channel, 'approve');
    this.changed();
    return { ok: true, reviewId: review.id, approval: { ...approval } };
  }

  revoke(input: { reviewId: string; actor: string; permission: Permission }): OpResult {
    const review = this.state.reviews[input.reviewId];
    if (!review) return { ok: false, reason: 'not_found' };
    if (!permissionAtLeast(input.permission, this.minApproverPermission())) return { ok: false, reason: 'insufficient_permission' };
    if (!review.approval || review.approval.revokedAt) return { ok: false, reason: 'not_approved' };
    if (isTerminal(review.state)) return { ok: false, reason: 'review_finished' };
    review.approval.revokedAt = iso(this.clock.now());
    this.audit({
      actor: { type: 'user', id: input.actor },
      action: 'approval_revoked',
      target: { repository: this.state.repository, prNumber: review.target.prNumber, sha: review.target.headSha, reviewId: review.id },
      outcome: 'success',
      reason: 'revoked',
    });
    if (review.state === 'queued') this.transition(review, 'pending_approval', 'approval_revoked');
    else this.cancelInternal(review, 'approval_revoked', { type: 'user', id: input.actor });
    this.changed();
    return { ok: true };
  }

  /** True when the review holds an unrevoked approval for its own head, and that head is still the PR head. */
  private authorized(review: Review): boolean {
    const pr = this.state.prs[String(review.target.prNumber)];
    return Boolean(pr && pr.open && pr.headSha === review.target.headSha && review.approval && !review.approval.revokedAt && review.approval.headSha === review.target.headSha);
  }

  /* ------------------------------------------------------------ execution */

  /** AUTHZ-007: authorization is validated again at the moment execution starts. */
  startExecution(reviewId: string): OpResult {
    const review = this.state.reviews[reviewId];
    if (!review) return { ok: false, reason: 'not_found' };
    if (review.state !== 'queued') return { ok: false, reason: 'not_queued:' + review.state };
    if (!this.authorized(review)) {
      this.transition(review, 'pending_approval', 'authorization_no_longer_valid');
      this.changed();
      return { ok: false, reason: 'not_authorized' };
    }
    this.transition(review, 'running', 'execution_started');
    this.audit({
      actor: { type: 'system', id: 'orchestrator' },
      action: 'execution_started',
      target: { repository: this.state.repository, prNumber: review.target.prNumber, sha: review.target.headSha, reviewId },
      outcome: 'success',
      reason: 'approved_by:' + review.approval!.approver,
    });
    this.changed();
    return { ok: true };
  }

  /**
   * LIFE-006 / AUTHZ-007: called at every stage boundary. Anything other than
   * `continue` means no further stage may start.
   */
  checkpoint(reviewId: string): Checkpoint {
    const review = this.state.reviews[reviewId];
    if (!review) return { action: 'stop', reason: 'not_found', state: 'failed' };
    if (review.state !== 'running') return { action: 'stop', reason: review.cancelReason ?? review.state, state: review.state };
    if (!this.authorized(review)) {
      this.cancelInternal(review, 'authorization_no_longer_valid', { type: 'system', id: 'orchestrator' });
      this.changed();
      return { action: 'stop', reason: 'authorization_no_longer_valid', state: review.state };
    }
    return { action: 'continue' };
  }

  /**
   * LIFE-003 / LIFE-008: record that a stage attempt starts. Refused once the stage has completed or the review stopped.
   * TESTGEN-005: a stage after the publication starts only once the verdict is published, and ends once: a recorded
   * failure is its outcome, not a reason to run it again.
   */
  stageStarted(reviewId: string, stage: StageName): { run: true; attempt: number } | { run: false; reason: string } {
    const review = this.state.reviews[reviewId];
    if (!review) return { run: false, reason: 'not_found' };
    if (review.state !== 'running') return { run: false, reason: 'review_' + review.state };
    const rec = review.stages.find((s) => s.stage === stage)!;
    if (rec.status === 'succeeded' || rec.status === 'skipped') return { run: false, reason: 'already_completed' };
    if (afterPublication(stage) && rec.status === 'failed') return { run: false, reason: 'already_completed' };
    if (afterPublication(stage) && !this.verdictPublished(reviewId)) return { run: false, reason: 'not_published' };
    rec.status = 'running';
    rec.attempts += 1;
    rec.startedAt ??= iso(this.clock.now());
    rec.endedAt = null;
    rec.errorCode = null;
    rec.message = null;
    this.touch(review);
    this.changed();
    return { run: true, attempt: rec.attempts };
  }

  stageFinished(reviewId: string, stage: StageName, outcome: { status: 'succeeded' } | { status: 'skipped'; message: string } | { status: 'failed'; errorCode: ErrorCode; message: string }): OpResult {
    const review = this.state.reviews[reviewId];
    if (!review) return { ok: false, reason: 'not_found' };
    const rec = review.stages.find((s) => s.stage === stage)!;
    if (rec.status === 'succeeded' || rec.status === 'skipped') return { ok: false, reason: 'already_completed' };
    // LIFE-006: nothing is recorded as progress after the review stopped.
    if (review.state !== 'running' && outcome.status !== 'failed') return { ok: false, reason: 'review_' + review.state };
    rec.status = outcome.status;
    rec.endedAt = iso(this.clock.now());
    rec.errorCode = outcome.status === 'failed' ? outcome.errorCode : null;
    rec.message = outcome.status === 'succeeded' ? null : outcome.message;
    this.touch(review);
    this.changed();
    return { ok: true };
  }

  /** Mark every stage that has not run as skipped, once the review can no longer continue. */
  private skipRemaining(review: Review, why: string): void {
    for (const s of review.stages) {
      if (s.status === 'pending' || s.status === 'running') {
        if (s.status === 'running') s.endedAt = iso(this.clock.now());
        s.status = s.status === 'running' ? 'failed' : 'skipped';
        s.message ??= why;
      }
    }
  }

  fail(reviewId: string, failure: { code: ErrorCode; message: string; stage: StageName | null }): OpResult {
    const review = this.state.reviews[reviewId];
    if (!review) return { ok: false, reason: 'not_found' };
    const to: ReviewState = failure.code === 'budget_exhausted' ? 'budget_exhausted' : 'failed';
    if (!this.transition(review, to, failure.code)) return { ok: false, reason: 'illegal_transition' };
    review.failure = failure;
    if (to === 'budget_exhausted') review.partial = true;
    this.skipRemaining(review, 'review ' + to);
    this.audit({
      actor: { type: 'system', id: 'orchestrator' },
      action: 'execution_failed',
      target: { repository: this.state.repository, prNumber: review.target.prNumber, sha: review.target.headSha, reviewId },
      outcome: 'failure',
      reason: failure.code,
    });
    this.changed();
    return { ok: true };
  }

  cancel(input: { reviewId: string; reason: string; actor: { type: 'user' | 'system' | 'github_app'; id: string } }): OpResult {
    const review = this.state.reviews[input.reviewId];
    if (!review) return { ok: false, reason: 'not_found' };
    if (isTerminal(review.state)) return { ok: false, reason: 'review_finished' };
    this.cancelInternal(review, input.reason, input.actor);
    this.changed();
    return { ok: true };
  }

  private cancelInternal(review: Review, reason: string, actor: { type: 'user' | 'system' | 'github_app'; id: string }): void {
    if (!this.transition(review, 'cancelled', reason)) return;
    review.cancelReason = reason;
    this.skipRemaining(review, 'cancelled: ' + reason);
    this.audit({
      actor,
      action: 'review_cancelled',
      target: { repository: this.state.repository, prNumber: review.target.prNumber, sha: review.target.headSha, reviewId: review.id },
      outcome: 'success',
      reason,
    });
  }

  private supersede(review: Review): void {
    const hadApproval = Boolean(review.approval && !review.approval.revokedAt);
    if (!this.transition(review, 'superseded', 'new_head')) return;
    this.skipRemaining(review, 'superseded by a newer commit');
    const target = { repository: this.state.repository, prNumber: review.target.prNumber, sha: review.target.headSha, reviewId: review.id };
    const actor = { type: 'github_app' as const, id: 'webhook' };
    if (hadApproval) this.audit({ actor, action: 'approval_invalidated', target, outcome: 'success', reason: 'new_head_commit' });
    this.audit({ actor, action: 'review_superseded', target, outcome: 'success', reason: 'new_head_commit' });
  }

  /* --------------------------------------------------------- human login */

  awaitHumanAuth(reviewId: string): OpResult {
    const review = this.state.reviews[reviewId];
    if (!review) return { ok: false, reason: 'not_found' };
    if (!this.transition(review, 'awaiting_human_auth', 'human_auth_requested')) return { ok: false, reason: 'illegal_transition' };
    this.audit({
      actor: { type: 'system', id: 'orchestrator' },
      action: 'human_auth_requested',
      target: { repository: this.state.repository, prNumber: review.target.prNumber, sha: review.target.headSha, reviewId },
      outcome: 'success',
      reason: 'awaiting_human_auth',
    });
    this.changed();
    return { ok: true };
  }

  resumeFromHumanAuth(reviewId: string, actor: string): OpResult {
    const review = this.state.reviews[reviewId];
    if (!review) return { ok: false, reason: 'not_found' };
    if (review.state !== 'awaiting_human_auth') return { ok: false, reason: 'not_waiting' };
    this.transition(review, 'running', 'human_auth_completed');
    this.audit({
      actor: { type: 'user', id: actor },
      action: 'human_auth_completed',
      target: { repository: this.state.repository, prNumber: review.target.prNumber, sha: review.target.headSha, reviewId },
      outcome: 'success',
      reason: 'resumed',
    });
    this.changed();
    return { ok: true };
  }

  /* ---------------------------------------------------------- publication */

  /**
   * LIFE-007 / GH-003: the atomic decision to publish. Granted only while the
   * review is running, still authorized, and its head SHA is the pull
   * request's current head. The permit is recorded; only then may the
   * orchestrator call GitHub.
   */
  authorizePublication(reviewId: string, opts: PublicationPermitOptions = {}): { ok: true; sha: string } | { ok: false; reason: string } {
    const review = this.state.reviews[reviewId];
    if (!review) return { ok: false, reason: 'not_found' };
    const refuse = (reason: string) => {
      this.audit({
        actor: { type: 'system', id: 'orchestrator' },
        action: 'publication_skipped',
        target: { repository: this.state.repository, prNumber: review.target.prNumber, sha: review.target.headSha, reviewId },
        outcome: 'denied',
        reason,
      });
      return { ok: false as const, reason };
    };
    if (review.state !== 'running') return refuse('review_' + review.state);
    // CLASS-007: nothing is published as a result unless every earlier stage ran or was explicitly skipped.
    // PERF-006: an interim publication may precede the end of performance measurement. VISUAL-008, LIFE-015:
    // the verdict does not depend on visual descriptions, so it may precede their end; the edit that adds them may not.
    // TESTGEN-005: test candidates come after the publication, so nothing published waits for them.
    const unfinished = (st: Review['stages'][number]) => st.status === 'running' || st.status === 'pending';
    const waiting = (st: Review['stages'][number]) =>
      (opts.interim === true && st.stage === 'measure_performance' && unfinished(st)) || (opts.enrichment !== true && st.stage === 'describe_visual' && unfinished(st));
    if (review.stages.some((st) => st.stage !== 'publish' && !afterPublication(st.stage) && st.status !== 'succeeded' && st.status !== 'skipped' && !waiting(st))) return refuse('stages_incomplete');
    const pr = this.state.prs[String(review.target.prNumber)]!;
    if (pr.headSha !== review.target.headSha) {
      // Defence in depth: supersession normally got here first.
      this.supersede(review);
      this.changed();
      return refuse('stale_head');
    }
    if (!this.authorized(review)) {
      this.cancelInternal(review, 'authorization_no_longer_valid', { type: 'system', id: 'orchestrator' });
      this.changed();
      return refuse('not_authorized');
    }
    // LIFE-015: an edit follows a published verdict, and nothing published after a verdict (the edit, or the
    // verdict again on a retried step) carries another conclusion.
    const verdict = this.state.publications.find((p) => p.reviewId === reviewId && !p.interim && !p.enrichment);
    if (opts.enrichment && !verdict) return refuse('no_verdict');
    if (verdict && !opts.interim && (verdict.conclusion !== undefined || opts.enrichment) && verdict.conclusion !== opts.conclusion) return refuse('verdict_changed');
    this.state.publications.push({
      reviewId,
      sha: review.target.headSha,
      headAtPublication: pr.headSha,
      at: iso(this.clock.now()),
      ...(opts.interim ? { interim: true } : {}),
      ...(opts.enrichment ? { enrichment: true } : {}),
      ...(opts.conclusion && !opts.interim ? { conclusion: opts.conclusion } : {}),
    });
    this.audit({
      actor: { type: 'system', id: 'orchestrator' },
      action: 'result_published',
      target: { repository: this.state.repository, prNumber: review.target.prNumber, sha: review.target.headSha, reviewId },
      outcome: 'success',
      reason: opts.interim ? 'interim_publication_authorized' : opts.enrichment ? 'enrichment_authorized' : 'publication_authorized',
    });
    this.changed();
    return { ok: true, sha: review.target.headSha };
  }

  /** The review finished and its result was published. */
  complete(reviewId: string, opts: { partial?: boolean } = {}): OpResult {
    const review = this.state.reviews[reviewId];
    if (!review) return { ok: false, reason: 'not_found' };
    // An interim publication (PERF-006) does not finish a review; only the final one does.
    if (!this.state.publications.some((p) => p.reviewId === reviewId && !p.interim)) return { ok: false, reason: 'not_published' };
    // TESTGEN-005: the review ends once the stages after the publication have ended (succeeded, skipped or failed).
    if (review.state === 'running' && review.stages.some((st) => afterPublication(st.stage) && (st.status === 'pending' || st.status === 'running'))) return { ok: false, reason: 'stages_incomplete' };
    if (!this.transition(review, 'succeeded', 'completed')) return { ok: false, reason: 'illegal_transition' };
    review.partial = opts.partial ?? review.partial;
    this.audit({
      actor: { type: 'system', id: 'orchestrator' },
      action: 'execution_completed',
      target: { repository: this.state.repository, prNumber: review.target.prNumber, sha: review.target.headSha, reviewId },
      outcome: 'success',
      reason: review.partial ? 'partial' : 'complete',
    });
    this.changed();
    return { ok: true };
  }

  /** LIFE-015: the review's verdict (a publication that is neither interim nor the comment edit) is out. */
  private verdictPublished(reviewId: string): boolean {
    return this.state.publications.some((p) => p.reviewId === reviewId && !p.interim && !p.enrichment);
  }

  setPartial(reviewId: string): void {
    const review = this.state.reviews[reviewId];
    if (review && !review.partial) {
      review.partial = true;
      this.changed();
    }
  }

  /* ------------------------------------------------------------ internals */

  /**
   * LIFE-002: the only place a review's state changes. An illegal transition
   * leaves the state untouched and is recorded.
   */
  transition(reviewOrId: Review | string, to: ReviewState, why: string): boolean {
    const review = typeof reviewOrId === 'string' ? this.state.reviews[reviewOrId] : reviewOrId;
    if (!review) return false;
    if (!canTransition(review.state, to)) {
      this.state.rejectedTransitions.push({ reviewId: review.id, from: review.state, to, at: iso(this.clock.now()), why });
      if (this.state.rejectedTransitions.length > 200) this.state.rejectedTransitions.shift();
      return false;
    }
    review.state = to;
    this.touch(review);
    return true;
  }

  private touch(review: Review): void {
    review.updatedAt = iso(this.clock.now());
  }

  private reviewFor(prNumber: number, sha: string): Review | undefined {
    const id = this.state.byTarget[targetKey(prNumber, sha)];
    return id ? this.state.reviews[id] : undefined;
  }

  private liveReviews(prNumber: number): Review[] {
    return Object.values(this.state.reviews).filter((r) => r.target.prNumber === prNumber && LIVE_STATES.includes(r.state));
  }

  private pruneDeliveries(): void {
    const ids = Object.keys(this.state.deliveries);
    if (ids.length <= this.deliveryMemory) return;
    ids.sort((a, b) => this.state.deliveries[a]!.at - this.state.deliveries[b]!.at);
    for (const id of ids.slice(0, ids.length - this.deliveryMemory)) delete this.state.deliveries[id];
  }

  private changed(): void {
    this.onChange(this.state);
  }
}

export const targetKey = (prNumber: number, headSha: string): string => prNumber + ':' + headSha;
