/** Test helpers. Not used by production code. */
import { RepoConfig, STAGES, type AuditInput, type Permission } from '@yomorai/schemas';
import { Coordinator, emptyState, type CoordinatorState, type Policy, type PullRequestEvent, type PullRequestSnapshot } from './coordinator.ts';
import { ManualClock, SequentialIds } from './ports.ts';
import { afterPublication } from './lifecycle.ts';

export const sha = (n: number): string => n.toString(16).padStart(2, '0').repeat(20);

export const basePolicy = (over: { triggers?: Partial<RepoConfig['triggers']>; trust?: Partial<RepoConfig['trust']> } = {}): Policy => {
  const cfg = RepoConfig.parse({
    version: 1,
    environments: {
      production: { origins: ['https://app.example.com'], discovery: [{ type: 'static', url: 'https://app.example.com' }] },
      preview: { origins: ['https://preview.example.com'], discovery: [{ type: 'github-deployments' }] },
    },
  });
  return { triggers: { ...cfg.triggers, ...over.triggers }, trust: { ...cfg.trust, ...over.trust } };
};

export interface Harness {
  c: Coordinator;
  clock: ManualClock;
  audit: AuditInput[];
  persisted: () => CoordinatorState | null;
  pr: (n: number, headN: number, over?: Partial<PullRequestSnapshot>) => PullRequestSnapshot;
  deliver: (id: string, action: PullRequestEvent['action'], pr: PullRequestSnapshot, changedPaths?: string[]) => ReturnType<Coordinator['handlePullRequestEvent']>;
  approve: (prNumber: number, headN: number, actor?: string, permission?: Permission) => ReturnType<Coordinator['approve']>;
}

export function harness(opts: { policy?: Policy; isOrgRepo?: boolean; state?: CoordinatorState } = {}): Harness {
  const clock = new ManualClock();
  const audit: AuditInput[] = [];
  let persisted: CoordinatorState | null = null;
  const c = new Coordinator(opts.state ?? emptyState('acme/shop', opts.isOrgRepo ?? true), opts.policy ?? basePolicy(), {
    clock,
    ids: new SequentialIds(),
    audit: (r) => void audit.push(r),
    onChange: (s) => (persisted = structuredClone(s)),
    configVersion: 'cfg-1',
  });
  let seq = 0;
  const pr = (n: number, headN: number, over: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot => ({
    number: n,
    headSha: sha(headN),
    baseSha: sha(0),
    baseRef: 'main',
    author: 'dev-ada',
    isFork: false,
    isDraft: false,
    labels: [],
    seq: ++seq,
    ...over,
  });
  return {
    c,
    clock,
    audit,
    persisted: () => persisted,
    pr,
    deliver: (id, action, snapshot, changedPaths) => c.handlePullRequestEvent({ deliveryId: id, action, pr: snapshot, changedPaths }),
    approve: (prNumber, headN, actor = 'maint-mia', permission = 'maintain') => c.approve({ prNumber, sha: sha(headN), actor, permission, channel: 'comment' }),
  };
}

/** Complete every stage before `publish`, as the orchestrator would. */
export function finishStages(c: Coordinator, reviewId: string): void {
  for (const stage of STAGES) {
    if (stage === 'publish') break;
    if (c.stageStarted(reviewId, stage).run) c.stageFinished(reviewId, stage, { status: 'succeeded' });
  }
}

/** Complete the stages after `publish` (TESTGEN-005), once the verdict is out, as the orchestrator would. */
export function finishAfterPublication(c: Coordinator, reviewId: string): void {
  for (const stage of STAGES.filter(afterPublication)) if (c.stageStarted(reviewId, stage).run) c.stageFinished(reviewId, stage, { status: 'succeeded' });
}
