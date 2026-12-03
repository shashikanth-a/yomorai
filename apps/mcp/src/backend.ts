import { readSpendView } from '@yomorai/core';
import { readVerified, evidenceExpiredAt, reusableEvidence } from '@yomorai/storage';
import {
  TERMINAL_STATES,
  YomoraiError,
  type EvidenceItem,
  type EvidenceStatus,
  type Finding,
  type IntentRecord,
  type Review,
  type ReviewReport,
  type Scenario,
  type TestCandidate,
  type SpendView,
} from '@yomorai/schemas';
import type { Io } from '../../cli/src/io.ts';
import { failingFindings, httpUrl, openLocalState, requireReview, runLocalReview, type LocalReviewResult } from '../../cli/src/local.ts';
import { readGit } from '../../cli/src/git.ts';
import { dataDirFor, findConfigFile, readConfigFile, readProject } from '../../cli/src/project.ts';
import { RemoteClient } from '../../cli/src/remote.ts';
import { invalidInput } from './errors.ts';

/**
 * Where reviews run and are read from. Local: the same engine, coordinator,
 * budget ledger and production guard as the CLI, in a data directory.
 * Remote: a deployment's API, with the caller's scoped token; approval and
 * budgets are enforced there exactly as for any other client (MCP-004).
 */

export type BackendIo = Pick<Io, 'env' | 'cwd' | 'fetch' | 'home'>;

export interface StartInput {
  repository?: string;
  prNumber?: number;
  productionUrl?: string;
  previewUrl?: string;
  categories?: string[];
  routes?: string[];
  viewports?: string[];
}

export interface StartOutput {
  reviewId: string;
  status: Review['state'];
  /** False when nothing was started, e.g. the review waits for approval. */
  started: boolean;
  message: string;
  allowlisted: string[];
}

export interface StatusOutput {
  review: Review;
  report: ReviewReport | null;
  findings: Finding[];
  /** BUDGET-008: the review's spend from the ledger; null when the deployment does not serve it. */
  spend?: SpendView | null;
}

export interface EvidenceOutput {
  item: EvidenceItem;
  status: EvidenceStatus;
  /** Reads the content, verified against its hash. */
  read(): Promise<Uint8Array>;
}

export interface Backend {
  readonly mode: 'local' | 'remote';
  startReview(input: StartInput): Promise<StartOutput>;
  status(reviewId: string): Promise<StatusOutput>;
  findings(reviewId: string): Promise<Finding[]>;
  findingEvidence(reviewId: string, findingId: string): Promise<{ finding: Finding; evidence: EvidenceOutput[]; supported: boolean }>;
  affected(reviewId: string): Promise<{ intent: IntentRecord | null; scenarios: Scenario[] }>;
  testCandidates(reviewId: string): Promise<TestCandidate[]>;
  close(): Promise<void>;
}

/* ------------------------------------------------------------------- local */

export interface LocalRunInput {
  productionUrl: string;
  previewUrl: string;
  repository?: string;
  prNumber?: number;
  scope: { categories?: string[]; routes?: string[]; viewports?: string[] };
  onStage?: (stage: string, status: string) => void;
  onReviewCreated?: (reviewId: string) => void;
}

/** Runs one local review of two URLs to completion. Both URLs must be http(s); their origins are added to this run's allowlists. */
export async function runLocal(io: BackendIo, dataDir: string, input: LocalRunInput): Promise<LocalReviewResult> {
  httpUrl(input.productionUrl, 'baseline');
  httpUrl(input.previewUrl, 'changed');
  const configPath = findConfigFile(io);
  const loaded = configPath ? await readConfigFile(configPath) : null;
  const repository = input.repository ?? readProject(io).repository;
  // CLI-010: named after the repository, branch and head commit git reports in the working directory.
  const git = await readGit(io.cwd);
  return runLocalReview({
    io,
    productionUrl: input.productionUrl,
    previewUrl: input.previewUrl,
    loaded,
    ...(repository ? { repository } : git.repositoryFrom === 'remote' ? { repository: git.repository } : {}),
    git,
    dataDir,
    ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
    scope: input.scope,
    actor: 'local:mcp',
    ...(input.onStage ? { onStage: (e) => input.onStage!(e.stage, e.status) } : {}),
    ...(input.onReviewCreated ? { onReviewCreated: input.onReviewCreated } : {}),
  });
}

export const allowlistText = (r: LocalReviewResult): string[] => r.allowlisted.map((a) => a.origin + ' (' + a.environment + ')');

export function createLocalBackend(io: BackendIo, opts: { dataDir?: string } = {}): Backend & { dataDir: string; running: Map<string, Promise<LocalReviewResult>> } {
  const dataDir = dataDirFor(io, opts.dataDir ?? io.env.YOMORAI_DATA_DIR);
  const running = new Map<string, Promise<LocalReviewResult>>();
  const withState = async <T>(fn: (s: Awaited<ReturnType<typeof openLocalState>>) => Promise<T>): Promise<T> => {
    const state = await openLocalState(dataDir);
    try {
      return await fn(state);
    } finally {
      state.close();
    }
  };
  return {
    mode: 'local',
    dataDir,
    running,
    async startReview(input) {
      if (!input.productionUrl || !input.previewUrl)
        throw invalidInput('A local review needs productionUrl and previewUrl. To review a pull request on a deployment, configure YOMORAI_URL and YOMORAI_TOKEN.');
      // The review runs in this process, through the same coordinator and budget ledger as `yomorai review`.
      let announce!: (id: string) => void;
      const created = new Promise<string>((resolve) => (announce = resolve));
      const run = runLocal(io, dataDir, {
        productionUrl: input.productionUrl,
        previewUrl: input.previewUrl,
        ...(input.repository ? { repository: input.repository } : {}),
        ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
        scope: { categories: input.categories, routes: input.routes, viewports: input.viewports },
        onReviewCreated: announce,
      });
      const first = await Promise.race([created.then((id) => ({ id })), run.then((result) => ({ result }))]);
      if ('result' in first) {
        const r = first.result;
        if (!r.reviewId)
          throw new YomoraiError(r.errorCode === 'deployment_not_ready' ? 'deployment_not_ready' : 'internal', r.reason ?? 'The review could not be started.', {
            retryable: r.errorCode === 'deployment_not_ready',
          });
        return { reviewId: r.reviewId, status: r.review?.state ?? 'failed', started: true, message: 'The review finished: ' + r.status + '.', allowlisted: allowlistText(r) };
      }
      running.set(first.id, run);
      void run.catch(() => {}).finally(() => running.delete(first.id));
      return {
        reviewId: first.id,
        status: 'running',
        started: true,
        message: 'The review is running locally. Read its progress with get_review_status.',
        allowlisted: [new URL(input.productionUrl).origin + ' (production)', new URL(input.previewUrl).origin + ' (preview)'],
      };
    },
    status: (reviewId) =>
      withState(async (s) => ({
        review: await requireReview(s, reviewId),
        report: await s.store.getReport(reviewId),
        findings: await s.store.listFindings(reviewId),
        spend: await readSpendView(s.store, { kind: 'review', id: reviewId, period: null }),
      })),
    findings: (reviewId) => withState(async (s) => (await requireReview(s, reviewId), s.store.listFindings(reviewId))),
    async findingEvidence(reviewId, findingId) {
      const state = await openLocalState(dataDir);
      try {
        const review = await requireReview(state, reviewId);
        const finding = (await state.store.listFindings(reviewId)).find((f) => f.id === findingId);
        if (!finding) throw new YomoraiError('not_found', 'Finding ' + findingId + ' does not exist in review ' + reviewId + '.');
        const evidence: EvidenceOutput[] = [];
        // STORE-010, as the API: a production id may name the capture this review reused from another (STORE-006);
        // a preview id, and anything else of another review, is never admitted, and counts as missing.
        const reused = new Set(finding.productionEvidence);
        let missing = 0;
        for (const id of [...new Set([...finding.productionEvidence, ...finding.previewEvidence])]) {
          const item = await state.store.getEvidence(id);
          if (!item || (item.reviewId !== reviewId && !(reused.has(id) && reusableEvidence(item, review)))) {
            missing++;
            continue;
          }
          let status: EvidenceStatus = 'verified';
          let bytes: Uint8Array | null = null;
          if (evidenceExpiredAt(item) !== null) status = 'expired';
          else {
            try {
              bytes = await readVerified(state.blobs, item.sha256);
            } catch (error) {
              status = error instanceof YomoraiError && error.code === 'evidence_integrity_failed' ? 'integrity_failed' : 'missing';
            }
          }
          const content = bytes;
          evidence.push({ item, status, read: async () => content ?? new Uint8Array() });
        }
        // STORE-002: a finding stands only on evidence that is all there and all matches its hash.
        return { finding, evidence, supported: missing === 0 && evidence.length > 0 && evidence.every((e) => e.status === 'verified') };
      } finally {
        state.close();
      }
    },
    affected: (reviewId) => withState(async (s) => (await requireReview(s, reviewId), { intent: await s.store.getIntent(reviewId), scenarios: await s.store.listScenarios(reviewId) })),
    testCandidates: (reviewId) => withState(async (s) => (await requireReview(s, reviewId), s.store.listTestCandidates({ reviewId }))),
    async close() {
      await Promise.allSettled([...running.values()]);
    },
  };
}

/* ------------------------------------------------------------------ remote */

export function createRemoteBackend(io: BackendIo, settings: { url: string; token: string }): Backend {
  const client = new RemoteClient({ baseUrl: settings.url, token: settings.token, fetch: io.fetch, client: 'mcp' });
  return {
    mode: 'remote',
    async startReview(input) {
      const repository = input.repository ?? readProject(io).repository;
      if (!repository || input.prNumber === undefined) throw invalidInput('A review on the deployment needs repository (owner/name) and prNumber.');
      const r = await client.startReview(repository, {
        prNumber: input.prNumber,
        ...(input.productionUrl ? { productionUrl: input.productionUrl } : {}),
        ...(input.previewUrl ? { previewUrl: input.previewUrl } : {}),
        ...(input.categories ? { categories: input.categories as never } : {}),
        ...(input.routes ? { routes: input.routes } : {}),
        ...(input.viewports ? { viewports: input.viewports } : {}),
      });
      // The deployment decides whether anything runs. A review that needs approval is reported as such and left alone.
      const waiting = r.state === 'pending_approval';
      return {
        reviewId: r.reviewId,
        status: r.state,
        started: !waiting && !TERMINAL_STATES.includes(r.state),
        message: waiting
          ? 'The review needs approval by a maintainer for this exact commit. Nothing has been executed.'
          : r.created
            ? 'The review was accepted by the deployment.'
            : 'A review of this commit already exists.',
        allowlisted: [],
      };
    },
    async status(reviewId) {
      const detail = await client.getReview(reviewId);
      const spend = await client.reviewSpend(reviewId).catch(() => null);
      return { review: detail.review, report: detail.report, findings: detail.report?.findings ?? (TERMINAL_STATES.includes(detail.review.state) ? await client.findings(reviewId) : []), spend };
    },
    findings: (reviewId) => client.findings(reviewId),
    async findingEvidence(reviewId, findingId) {
      const detail = await client.finding(reviewId, findingId);
      const views = [...detail.productionEvidence, ...detail.previewEvidence];
      return {
        finding: detail.finding,
        supported: detail.supported,
        evidence: views.map(({ status, contentUrl: _contentUrl, ...item }) => ({ item, status, read: async () => (await client.evidenceContent(item.id)).bytes })),
      };
    },
    async affected(reviewId) {
      const detail = await client.getReview(reviewId);
      return { intent: detail.intent ?? detail.report?.intent ?? null, scenarios: detail.scenarios };
    },
    async testCandidates(reviewId) {
      const detail = await client.getReview(reviewId);
      return client.tests(detail.review.target.repository, { reviewId });
    },
    async close() {},
  };
}

export function backendFromEnv(io: BackendIo): Backend {
  const url = io.env.YOMORAI_URL;
  const token = io.env.YOMORAI_TOKEN;
  if (url && token) return createRemoteBackend(io, { url, token });
  return createLocalBackend(io);
}

export { failingFindings };
