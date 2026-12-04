/**
 * TypeScript transcriptions of the `Next` relations of the TLA+ models in
 * formal/. Each `step` function returns the successor state, or null when the
 * action is not enabled in that state.
 *
 * The conformance tests apply the same generated action to a transcription
 * and to the real implementation, and require the implementation's abstract
 * state to equal the model's after every step. When a model changes, its
 * transcription must change with it, and the tests then show whether the
 * implementation still conforms.
 */

/* ------------------------------------------------- formal/approval/Approval.tla */

export interface ApprovalConstants {
  maxSha: number;
  maintainers: string[];
  author: string;
  selfApprove: boolean;
  /** AUTHZ-009: `trust.autoApproveAuthors` is set. */
  autoApprove: boolean;
  /** AUTHZ-009: the setting is `write` (true), or `maintain`/`admin` (false). */
  writeSetting: boolean;
}

/** The approver recorded for an approval by policy (the model value PolicyApprover). */
export const POLICY_APPROVER = 'policy';

/**
 * AUTHZ-009: what the delivery of a new head carries: a fork head or not, a draft or not, the author's live
 * permission, and the live permission of the delivery's sender (who opened the pull request or pushed the head).
 * `writer` is not read by anyone: it is whether whoever pushed the head met the setting, a fact about the head.
 */
export type ApprovalPerm = 'ok' | 'low' | 'unreadable';
export interface HeadDelivery {
  fork: boolean;
  draft: boolean;
  perm: ApprovalPerm;
  sender: ApprovalPerm;
  writer: 'ok' | 'low';
}
/** ReadyForReview: a draft gets its review; the sender is whoever clicked, not necessarily who pushed the head. */
export interface ReadyDelivery {
  perm: ApprovalPerm;
  sender: ApprovalPerm;
}

export interface ApprovalState {
  head: number;
  state: 'none' | 'pending_approval' | 'queued' | 'running' | 'done';
  approvals: string[]; // "sha:user", sorted
  executed: number[];
  everOk: number[];
  forkShas: number[];
  trustedShas: number[];
  senderShas: number[];
  writerShas: number[];
}

export type ApprovalAction =
  | ({ type: 'push' } & HeadDelivery)
  | ({ type: 'ready' } & ReadyDelivery)
  | { type: 'approve'; user: string; sha: number }
  /** AUTHZ-010, LIFE-019: `user` asks for a review of the head; `mayWait`: from the dashboard (true) or from GitHub (false). */
  | { type: 'request'; user: string; mayWait: boolean }
  | { type: 'revoke' }
  | { type: 'start' }
  | { type: 'finish' };

const uniq = <T>(xs: T[]): T[] => [...new Set(xs)].sort();

/** WriterPerms: anyone who can push to a same-repository branch holds write, so under `write` its writer meets it. */
export const writerPossible = (k: ApprovalConstants, fork: boolean, writer: 'ok' | 'low'): boolean => writer === 'ok' || !(k.writeSetting && !fork);

const byPolicy = (k: ApprovalConstants, kind: 'push' | 'open', fork: boolean, d: ReadyDelivery): boolean =>
  k.autoApprove && d.perm === 'ok' && d.sender === 'ok' && !fork && (kind === 'push' || k.writeSetting);

/** CreateReview: a review for head h, possibly approved by policy at once. */
function createReview(
  k: ApprovalConstants,
  s: ApprovalState,
  h: number,
  kind: 'push' | 'open',
  fork: boolean,
  d: ReadyDelivery,
): Pick<ApprovalState, 'state' | 'approvals' | 'everOk' | 'trustedShas' | 'senderShas'> {
  const policy = byPolicy(k, kind, fork, d);
  return {
    state: policy ? 'queued' : 'pending_approval',
    approvals: policy ? [h + ':' + POLICY_APPROVER] : [],
    everOk: policy ? uniq([...s.everOk, h]) : s.everOk,
    trustedShas: d.perm === 'ok' ? uniq([...s.trustedShas, h]) : s.trustedShas,
    senderShas: d.sender === 'ok' ? uniq([...s.senderShas, h]) : s.senderShas,
  };
}

const EMPTY: ApprovalState = { head: 1, state: 'none', approvals: [], executed: [], everOk: [], forkShas: [], trustedShas: [], senderShas: [], writerShas: [] };

/** Init: the pull request is opened with head 1 (kind "open"); a draft gets no review, otherwise it may be approved by policy at once. Null if the delivery is impossible. */
export function approvalInit(k: ApprovalConstants, d: HeadDelivery): ApprovalState | null {
  if (!writerPossible(k, d.fork, d.writer)) return null;
  const s: ApprovalState = { ...EMPTY, forkShas: d.fork ? [1] : [], writerShas: d.writer === 'ok' ? [1] : [] };
  return d.draft ? s : { ...s, ...createReview(k, s, 1, 'open', d.fork, d) };
}

export function approvalStep(k: ApprovalConstants, s: ApprovalState, a: ApprovalAction): ApprovalState | null {
  const canApprove = (u: string) => k.maintainers.includes(u) && (u !== k.author || k.selfApprove);
  switch (a.type) {
    case 'push': {
      // The sender of a push is its writer: the read is the writer's permission, or unreadable.
      if (s.head >= k.maxSha || !writerPossible(k, a.fork, a.writer) || (a.sender !== a.writer && a.sender !== 'unreadable')) return null;
      const h = s.head + 1;
      const t: ApprovalState = {
        ...s,
        head: h,
        forkShas: a.fork ? uniq([...s.forkShas, h]) : s.forkShas,
        writerShas: a.writer === 'ok' ? uniq([...s.writerShas, h]) : s.writerShas,
      };
      return a.draft ? { ...t, state: 'none', approvals: [] } : { ...t, ...createReview(k, s, h, 'push', a.fork, a) };
    }
    case 'ready':
      if (s.state !== 'none') return null;
      return { ...s, ...createReview(k, s, s.head, 'open', s.forkShas.includes(s.head), a) };
    case 'approve':
      // A maintainer may approve a draft's head too (state "none"): that creates its review, approved.
      if ((s.state !== 'pending_approval' && s.state !== 'none') || !canApprove(a.user) || a.sha !== s.head) return null;
      return { ...s, approvals: uniq([...s.approvals, a.sha + ':' + a.user]), everOk: uniq([...s.everOk, a.sha]), state: 'queued' };
    case 'request': {
      // Request(u, mayWait): no live review (none, or the head's review finished) creates one; a waiting one is kept.
      if (s.state !== 'none' && s.state !== 'pending_approval' && s.state !== 'done') return null;
      const kept = s.state === 'done' ? [] : s.approvals;
      if (canApprove(a.user)) return { ...s, approvals: uniq([...kept, s.head + ':' + a.user]), everOk: uniq([...s.everOk, s.head]), state: 'queued' };
      if (!a.mayWait) return null;
      return { ...s, approvals: kept, state: 'pending_approval' };
    }
    case 'revoke':
      if (s.state !== 'queued') return null;
      return { ...s, approvals: [], state: 'pending_approval' };
    case 'start':
      if (s.state !== 'queued' || !s.approvals.some((x) => x.startsWith(s.head + ':'))) return null;
      return { ...s, state: 'running', executed: uniq([...s.executed, s.head]) };
    case 'finish':
      if (s.state !== 'running') return null;
      return { ...s, state: 'done' };
  }
}

const approverOf = (x: string): string => x.slice(x.indexOf(':') + 1);
const shaOf = (x: string): number => Number(x.slice(0, x.indexOf(':')));
const byPolicyApprovals = (s: ApprovalState): number[] => s.approvals.filter((x) => approverOf(x) === POLICY_APPROVER).map(shaOf);

export const approvalInvariants: Record<string, (k: ApprovalConstants, s: ApprovalState) => boolean> = {
  ExecImpliesApprovedSha: (_k, s) => s.executed.every((x) => s.everOk.includes(x)),
  ApprovalsOnlyForHead: (_k, s) => s.approvals.every((x) => x.startsWith(s.head + ':')),
  ApproverHadPermission: (k, s) =>
    s.approvals.every((x) => {
      const u = approverOf(x);
      return (k.maintainers.includes(u) && (u !== k.author || k.selfApprove)) || (u === POLICY_APPROVER && k.autoApprove);
    }),
  NoExecOnStaleApproval: (_k, s) => s.state !== 'running' || s.approvals.some((x) => x.startsWith(s.head + ':')),
  PolicyApprovalOnlyTrustedSameRepo: (k, s) => byPolicyApprovals(s).every((x) => k.autoApprove && !s.forkShas.includes(x) && s.trustedShas.includes(x)),
  PolicyApprovalAuthorAndSenderTrusted: (_k, s) => byPolicyApprovals(s).every((x) => s.trustedShas.includes(x) && s.senderShas.includes(x)),
  PolicyApprovalWriterTrusted: (_k, s) => byPolicyApprovals(s).every((x) => s.writerShas.includes(x)),
  ExecOnlyByPermittedApproval: (k, s) =>
    s.state !== 'running' ||
    s.approvals.some((x) => {
      const u = approverOf(x);
      return shaOf(x) === s.head && ((k.maintainers.includes(u) && (u !== k.author || k.selfApprove)) || (u === POLICY_APPROVER && k.autoApprove));
    }),
  NoForkExecWithoutMaintainer: (_k, s) => !(s.state === 'running' && s.forkShas.includes(s.head)) || s.approvals.some((x) => shaOf(x) === s.head && approverOf(x) !== POLICY_APPROVER),
};

/* ----------------------------------------------- formal/execution/Execution.tla */

export interface ExecutionConstants {
  maxSha: number;
  nStages: number;
  maxRetry: number;
}

export type ExecReview = 'none' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'superseded';
export const EXEC_TERMINAL: ExecReview[] = ['succeeded', 'failed', 'cancelled', 'superseded'];

export interface ExecutionState {
  head: number;
  inbox: string[]; // "sha:k"
  seen: string[];
  known: number;
  review: Record<number, ExecReview>;
  stage: Record<number, number>;
  attempts: Record<number, number>;
  runs: Record<number, number>;
  doneCnt: Record<number, number[]>;
  pubLog: string[]; // "sha:knownAtPublication"
  /** LIFE-015: verdict published per SHA (0 = none yet), and the comment edits "sha:knownAtEdit:verdict". */
  verdict: Record<number, number>;
  editLog: string[];
  /** TESTGEN-005: test generation per SHA, after the verdict; `done` whether it generated candidates or failed. */
  tests: Record<number, 'pending' | 'done'>;
}

export type ExecutionAction =
  | { type: 'push' }
  | { type: 'deliver'; sha: number; k: 1 | 2 }
  | { type: 'start' | 'stageOk' | 'stageRetry' | 'stageFail' | 'restart' | 'cancel' | 'finish'; sha: number }
  | { type: 'publish' | 'edit'; sha: number; v: 1 | 2 }
  | { type: 'tests'; sha: number; failed: boolean };

export function executionInit(k: ExecutionConstants): ExecutionState {
  const shas = Array.from({ length: k.maxSha }, (_, i) => i + 1);
  const rec = <T>(v: () => T) => Object.fromEntries(shas.map((s) => [s, v()])) as Record<number, T>;
  return {
    head: 1,
    inbox: ['1:1', '1:2'],
    seen: [],
    known: 0,
    review: rec<ExecReview>(() => 'none'),
    stage: rec(() => 0),
    attempts: rec(() => 0),
    runs: rec(() => 0),
    doneCnt: rec(() => Array.from({ length: k.nStages }, () => 0)),
    pubLog: [],
    verdict: rec(() => 0),
    editLog: [],
    tests: rec<'pending' | 'done'>(() => 'pending'),
  };
}

export function executionStep(k: ExecutionConstants, s: ExecutionState, a: ExecutionAction): ExecutionState | null {
  const n = structuredClone(s);
  switch (a.type) {
    case 'push':
      if (s.head >= k.maxSha) return null;
      n.head = s.head + 1;
      n.inbox = uniq([...s.inbox, n.head + ':1', n.head + ':2']);
      return n;
    case 'deliver': {
      const d = a.sha + ':' + a.k;
      if (!s.inbox.includes(d) || s.seen.includes(d)) return null;
      n.seen = uniq([...s.seen, d]);
      if (a.sha < s.known || s.review[a.sha] !== 'none') return n;
      n.known = a.sha;
      for (const key of Object.keys(s.review)) {
        const sha = Number(key);
        if (sha === a.sha) n.review[sha] = 'queued';
        else if (sha < a.sha && (s.review[sha] === 'queued' || s.review[sha] === 'running')) n.review[sha] = 'superseded';
      }
      return n;
    }
    case 'start':
      if (s.review[a.sha] !== 'queued') return null;
      n.review[a.sha] = 'running';
      n.runs[a.sha] = s.runs[a.sha]! + 1;
      return n;
    case 'stageOk':
      if (s.review[a.sha] !== 'running' || s.stage[a.sha]! >= k.nStages) return null;
      n.doneCnt[a.sha]![s.stage[a.sha]!]! += 1;
      n.stage[a.sha] = s.stage[a.sha]! + 1;
      n.attempts[a.sha] = 0;
      return n;
    case 'stageRetry':
      if (s.review[a.sha] !== 'running' || s.stage[a.sha]! >= k.nStages || s.attempts[a.sha]! >= k.maxRetry) return null;
      n.attempts[a.sha] = s.attempts[a.sha]! + 1;
      return n;
    case 'stageFail':
      if (s.review[a.sha] !== 'running' || s.stage[a.sha]! >= k.nStages) return null;
      n.review[a.sha] = 'failed';
      return n;
    case 'restart':
      if (s.review[a.sha] !== 'running' || s.attempts[a.sha]! === 0) return null;
      n.attempts[a.sha] = 0;
      return n;
    case 'cancel':
      if (s.review[a.sha] !== 'queued' && s.review[a.sha] !== 'running') return null;
      n.review[a.sha] = 'cancelled';
      return n;
    case 'publish':
      if (s.review[a.sha] !== 'running' || s.stage[a.sha] !== k.nStages || a.sha !== s.known) return null;
      if (s.verdict[a.sha] !== 0 && s.verdict[a.sha] !== a.v) return null;
      n.verdict[a.sha] = a.v;
      n.pubLog = uniq([...s.pubLog, a.sha + ':' + s.known]);
      return n;
    case 'edit':
      if (s.verdict[a.sha] === 0 || s.review[a.sha] !== 'running' || a.sha !== s.known || a.v !== s.verdict[a.sha]) return null;
      n.editLog = uniq([...s.editLog, a.sha + ':' + s.known + ':' + a.v]);
      return n;
    case 'tests':
      // Generated or failed, the verdict stands and the review goes on (the model's failed branch changes nothing).
      if (s.review[a.sha] !== 'running' || s.tests[a.sha] !== 'pending' || s.verdict[a.sha] === 0) return null;
      n.tests[a.sha] = 'done';
      return n;
    case 'finish':
      if (s.review[a.sha] !== 'running' || s.verdict[a.sha] === 0 || s.tests[a.sha] !== 'done') return null;
      n.review[a.sha] = 'succeeded';
      return n;
  }
}

export const executionInvariants: Record<string, (s: ExecutionState) => boolean> = {
  AtMostOneExecPerTarget: (s) => Object.values(s.runs).every((r) => r <= 1),
  CompletedStageNotReRun: (s) => Object.values(s.doneCnt).every((c) => c.every((x) => x <= 1)),
  NoPublishWhenStale: (s) => s.pubLog.every((p) => p.split(':')[0] === p.split(':')[1]),
  AtMostOneLive: (s) => Object.values(s.review).filter((r) => r === 'queued' || r === 'running').length <= 1,
  EditNotStale: (s) => s.editLog.every((e) => e.split(':')[0] === e.split(':')[1]),
  EditKeepsVerdict: (s) => s.editLog.every((e) => Number(e.split(':')[2]) === s.verdict[Number(e.split(':')[0])]),
  TestsAfterVerdict: (s) => Object.keys(s.tests).every((k) => s.tests[Number(k)] !== 'done' || s.verdict[Number(k)] !== 0),
  VerdictStands: (s) => Object.keys(s.verdict).every((k) => s.verdict[Number(k)] === 0 || s.review[Number(k)] !== 'failed'),
  FinishedAfterTests: (s) => Object.keys(s.review).every((k) => s.review[Number(k)] !== 'succeeded' || s.tests[Number(k)] === 'done'),
};

/* ----------------------------------------------------- formal/budget/Budget.tla */

export interface BudgetConstants {
  limit: number;
  reviews: string[];
  maxCost: number;
  maxOps: number;
}

export interface BudgetModelState {
  committed: number;
  reserved: Record<string, number>;
  phase: Record<string, 'idle' | 'running' | 'exhausted'>;
  ops: Record<string, number>;
}

export type BudgetAction = { type: 'reserve'; review: string; cost: number } | { type: 'deny'; review: string } | { type: 'settle'; review: string; actual: number };

export const budgetInit = (k: BudgetConstants): BudgetModelState => ({
  committed: 0,
  reserved: Object.fromEntries(k.reviews.map((r) => [r, 0])),
  phase: Object.fromEntries(k.reviews.map((r) => [r, 'idle' as const])),
  ops: Object.fromEntries(k.reviews.map((r) => [r, 0])),
});

const totalReserved = (s: BudgetModelState) => Object.values(s.reserved).reduce((a, b) => a + b, 0);
export const budgetFits = (k: BudgetConstants, s: BudgetModelState, c: number) => s.committed + totalReserved(s) + c <= k.limit;

export function budgetStep(k: BudgetConstants, s: BudgetModelState, a: BudgetAction): BudgetModelState | null {
  const n = structuredClone(s);
  switch (a.type) {
    case 'reserve':
      if (s.phase[a.review] !== 'idle' || s.ops[a.review]! >= k.maxOps || !budgetFits(k, s, a.cost)) return null;
      n.reserved[a.review] = a.cost;
      n.phase[a.review] = 'running';
      return n;
    case 'deny': {
      const someDoesNotFit = Array.from({ length: k.maxCost }, (_, i) => i + 1).some((c) => !budgetFits(k, s, c));
      if (s.phase[a.review] !== 'idle' || s.ops[a.review]! >= k.maxOps || !someDoesNotFit) return null;
      n.phase[a.review] = 'exhausted';
      return n;
    }
    case 'settle':
      if (s.phase[a.review] !== 'running' || a.actual > s.reserved[a.review]!) return null;
      n.committed = s.committed + a.actual;
      n.reserved[a.review] = 0;
      n.phase[a.review] = 'idle';
      n.ops[a.review] = s.ops[a.review]! + 1;
      return n;
  }
}

export const budgetInvariants: Record<string, (k: BudgetConstants, s: BudgetModelState) => boolean> = {
  WithinBudget: (k, s) => s.committed + totalReserved(s) <= k.limit,
  NoOpWithoutReservation: (_k, s) => Object.keys(s.phase).every((r) => s.phase[r] !== 'running' || s.reserved[r]! > 0),
  IdleHoldsNothing: (_k, s) => Object.keys(s.phase).every((r) => s.phase[r] === 'running' || s.reserved[r] === 0),
};

/* ----------------------------------- formal/classification/Classification.tla */

export type Label = 'intended_change' | 'confirmed_regression' | 'unintended_change' | 'environmental_difference' | 'inconclusive';
export const LABELS: Label[] = ['intended_change', 'confirmed_regression', 'unintended_change', 'environmental_difference', 'inconclusive'];

export type IntentScope = 'none' | 'unscoped' | 'partial' | 'explicit';
export const INTENT_SCOPES: IntentScope[] = ['none', 'unscoped', 'partial', 'explicit'];
/** Where the cited item's quote occurs (INTENT-007); "none" also covers an untrusted model item. */
export type QuoteFact = 'none' | 'removed' | 'fragments' | 'diff' | 'author';
export const QUOTE_FACTS: QuoteFact[] = ['none', 'removed', 'fragments', 'diff', 'author'];
/** The strongest invariant of the intent covering the difference (CLASS-013). */
export type InvariantFact = 'none' | 'ungrounded' | 'broad' | 'scoped';
export const INVARIANT_FACTS: InvariantFact[] = ['none', 'ungrounded', 'broad', 'scoped'];
export type ModelSeverity = 'info' | 'medium' | 'high';
export type ModelConfidence = 'low' | 'high';

export interface ClassificationFacts {
  complete: boolean;
  /** Evidence completeness reaches minCompletenessForHigh; always true when `complete`. */
  enough: boolean;
  detFail: boolean;
  /** Scope of the cited intent item that matches the difference ("none": no item matches). */
  itemScope: IntentScope;
  /** Where the item's quote occurs, for a trustworthy item (INTENT-007). */
  quote: QuoteFact;
  /** The strongest invariant covering the difference (CLASS-013). */
  inv: InvariantFact;
  /** The item names a component matching the observed element. */
  element: boolean;
  /** CLASS-023: the observed element is within the item's targets, or it names none. Implied by `element`. */
  inTargets: boolean;
  /** CLASS-023: not a style or accessibility difference, or the author's words state its property class. */
  propStated: boolean;
  envCause: boolean;
  hint: 'medium' | 'high';
}

export interface ClassificationProposalFacts {
  label: Label;
  conf: ModelConfidence;
  /** The model proposes a severity one step above the hint. */
  raise: boolean;
}

export interface ClassificationOutcome {
  label: Label;
  severity: ModelSeverity;
  conf: ModelConfidence;
}

/** The model's `grounded` (INTENT-007). */
export const quoteGrounded = (f: ClassificationFacts): boolean => f.quote === 'diff' || f.quote === 'author';

/** The model's `NotContradicted` (CLASS-013 specificity). */
const notContradicted = (f: ClassificationFacts): boolean => f.inv === 'none' || f.inv === 'ungrounded' || (f.inv === 'broad' && f.itemScope === 'explicit' && f.quote === 'author' && f.element);

/** The model's `Covers` (CLASS-023). */
const covers = (f: ClassificationFacts): boolean => f.inTargets && f.propStated;

/** The model's `IntentAccepted` (CLASS-013, CLASS-023, INTENT-007). */
const intentAccepted = (f: ClassificationFacts, proposal: Label): boolean =>
  proposal === 'intended_change' && quoteGrounded(f) && (f.itemScope === 'explicit' || (f.itemScope === 'partial' && !f.detFail)) && notContradicted(f) && covers(f);

/** The model's `CoverageGap` (CLASS-023): grounded, in scope, not contradicted, coverage unverified. */
const coverageGap = (f: ClassificationFacts, proposal: Label): boolean =>
  proposal === 'intended_change' && quoteGrounded(f) && (f.itemScope === 'partial' || f.itemScope === 'explicit') && notContradicted(f) && !covers(f);

/** The model's `Decide` operator. */
export function classificationDecide(f: ClassificationFacts, proposal: Label): Label {
  if (!f.complete) return 'inconclusive';
  if (f.envCause) return 'environmental_difference';
  if (intentAccepted(f, proposal)) return 'intended_change';
  if (f.detFail) return 'confirmed_regression';
  if (coverageGap(f, proposal)) return 'inconclusive';
  if (proposal === 'inconclusive') return 'inconclusive';
  return 'unintended_change';
}

const deterministic = (l: Label) => l === 'confirmed_regression' || l === 'environmental_difference';

/** The model's `Gate`: label, then `Confidence` and `Severity` (CLASS-005, CLASS-012). */
export function classificationOutcome(f: ClassificationFacts, p: ClassificationProposalFacts): ClassificationOutcome {
  const label = classificationDecide(f, p.label);
  const conf: ModelConfidence = !f.complete ? 'low' : deterministic(label) ? 'high' : p.label === label || label === 'unintended_change' ? p.conf : 'low';
  // CLASS-015: the proposed severity is never applied; `p.raise` changes nothing.
  const base = f.hint;
  let severity: ModelSeverity;
  if (label === 'intended_change' || label === 'environmental_difference') severity = 'info';
  else if (base === 'high' && (!f.enough || (!deterministic(label) && conf === 'low'))) severity = 'medium';
  else severity = base;
  return { label, severity, conf };
}

export const classificationInvariants: Record<string, (f: ClassificationFacts, o: ClassificationOutcome) => boolean> = {
  ConfirmedNeedsCompleteEvidence: (f, { label: l }) => l !== 'confirmed_regression' || (f.complete && f.detFail),
  IntendedNeedsIntentRef: (f, { label: l }) => l !== 'intended_change' || (f.complete && f.itemScope !== 'none'),
  IntendedNeedsGroundedScopedItem: (f, { label: l }) => l !== 'intended_change' || (quoteGrounded(f) && (f.itemScope === 'partial' || f.itemScope === 'explicit')),
  InvariantRespected: (f, { label: l }) => l !== 'intended_change' || notContradicted(f),
  IntendedNeedsVerifiedCoverage: (f, { label: l }) => l !== 'intended_change' || covers(f),
  SeverityNotRaisedByModel: (f, o) => o.severity !== 'high' || f.hint === 'high',
  FailureIntendedOnlyByExplicitItem: (f, { label: l }) => !(l === 'intended_change' && f.detFail) || f.itemScope === 'explicit',
  DeterministicSeverityKept: (f, o) => !(o.label === 'confirmed_regression' && f.hint === 'high') || o.severity === 'high',
  DeterministicConfidence: (_f, o) => !deterministic(o.label) || o.conf === 'high',
  MissingEvidenceNotNegative: (f, { label: l }) => f.complete || l === 'inconclusive',
  EnvironmentalNeedsCause: (f, { label: l }) => l !== 'environmental_difference' || f.envCause,
};

/** The model's `GapNotUnintended` (CLASS-023): a grounded, in-scope, uncontradicted citation never ends unintended. */
export const gapNotUnintended = (f: ClassificationFacts, proposal: Label, o: ClassificationOutcome): boolean =>
  !(o.label === 'unintended_change' && proposal === 'intended_change') ||
  !(
    quoteGrounded(f) &&
    (f.itemScope === 'partial' || f.itemScope === 'explicit') &&
    (f.inv === 'none' || f.inv === 'ungrounded' || (f.inv === 'broad' && f.itemScope === 'explicit' && f.quote === 'author' && f.element))
  );

export type PerfVerdictLabel = 'regression' | 'improvement' | 'within_noise' | 'incomparable';
/** PERF-004 as modelled: an incomparable measurement admits only `incomparable`. */
export const perfVerdictAllowed = (comparable: boolean, v: PerfVerdictLabel): boolean => (comparable ? v !== 'incomparable' : v === 'incomparable');
