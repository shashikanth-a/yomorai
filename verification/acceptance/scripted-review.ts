/**
 * A whole review over a scripted browser, for acceptance tests of what happens around model calls and
 * costs. Preview adds a button (a difference a model judges) and, optionally, throws a page error (a
 * deterministic failure the gate decides alone).
 */
import { encodePng } from '@yomorai/analysis-visual';
import { ManualClock, SequentialIds, type BrowserProvider, type ExecutionRequest, type ExecutionResult, type ModelProvider, type ModelRequest } from '@yomorai/core';
import type { ScoreExporter, Tracer } from '@yomorai/telemetry';
import { RepoConfig, type DomNode, type DomSnapshot, type PullRequestInfo, type RepoConfigInput } from '@yomorai/schemas';
import { createLocalEngine } from '../../packages/adapters-node/src/local.ts';

const png = encodePng({ width: 8, height: 8, data: new Uint8Array(8 * 8 * 4).fill(200) });
const node = (id: number, parent: number | null, tag: string, extra: Partial<DomNode> = {}): DomNode => ({
  id,
  parent,
  depth: parent === null ? 0 : 1,
  tag,
  attrs: {},
  text: '',
  box: { x: 0, y: id * 40, width: 300, height: 30 },
  visible: true,
  interactive: false,
  role: null,
  name: null,
  styles: {},
  path: 'html>' + tag + ':' + id,
  ...extra,
});

export function scriptedBrowser(opts: { pageError?: boolean; menu?: boolean } = {}): BrowserProvider & { executions: ExecutionRequest[] } {
  const executions: ExecutionRequest[] = [];
  return {
    name: 'scripted',
    executions,
    async execute(req: ExecutionRequest): Promise<ExecutionResult> {
      executions.push(req);
      const extra = req.environment === 'preview' ? [node(2, 0, 'button', { interactive: true, role: 'button', name: 'Join the sale', attrs: { class: 'cta' } })] : [];
      const dom: DomSnapshot = {
        url: req.baseUrl + '/',
        title: 'Shop',
        viewport: { width: 1440, height: 900 },
        document: { width: 1440, height: 900 },
        nodes: [
          node(0, null, 'body'),
          node(1, 0, 'p', { text: 'Sale', attrs: { class: 'promo' } }),
          ...(opts.menu ? [node(3, 0, 'button', { interactive: true, role: 'button', name: 'Open menu', text: 'Open menu', attrs: { id: 'menu-toggle', 'data-testid': 'menu-toggle' } })] : []),
          ...extra,
        ],
        truncated: false,
      };
      const runtime =
        opts.pageError && req.environment === 'preview'
          ? [{ type: 'page_error' as const, message: 'TypeError: cart is undefined', url: req.baseUrl + '/', stepIndex: 0, timestamp: '2026-11-30T10:00:00.000Z' }]
          : [];
      return {
        executionId: req.executionId,
        environment: req.environment,
        scenarioId: req.scenario.id,
        browserProvider: 'scripted',
        browserVersion: '131.0',
        startedAt: '2026-11-30T10:00:00.000Z',
        endedAt: '2026-11-30T10:00:01.000Z',
        steps: {
          steps: req.scenario.steps.map((s, index) => ({ index, action: s.action, outcome: 'succeeded' as const, url: req.baseUrl + '/', dialogOpen: false, durationMs: 1 })),
          completed: true,
          stoppedBefore: null,
        },
        checkpoints: [{ name: 'final', afterStep: req.scenario.steps.length - 1, screenshot: png, dom, axTree: { nodes: [] }, focusOrder: null, axe: null, missing: [] }],
        runtime,
        resources: { entries: [] },
        blocked: [],
        firstGuardedStep: null,
        authChallenge: null,
        browserSeconds: 2,
        capture: req.capture ?? 'full',
      };
    },
    async close() {},
  };
}

export function configWith(over: Partial<RepoConfigInput> = {}): RepoConfig {
  return RepoConfig.parse({
    version: 1,
    environments: {
      production: { origins: ['https://app.example.com'], discovery: [{ type: 'static', url: 'https://app.example.com' }] },
      preview: { origins: ['https://preview.example.com'], discovery: [{ type: 'static', url: 'https://preview.example.com' }] },
    },
    routes: { framework: 'none', discover: [], include: [{ path: '/', critical: true }] },
    defaultViewports: ['desktop-1440'],
    cache: { productionTtlMinutes: 0 },
    ...over,
  });
}

export async function scriptedReview(opts: {
  config?: RepoConfig;
  models?: { visual?: ModelProvider | null; reasoning?: ModelProvider | null };
  fallback?: ModelProvider | null;
  pageError?: boolean;
  title?: string;
  body?: string;
  /** LIFE-017: trace the review (and send its scores) through these, as a host would. */
  tracer?: Tracer;
  scores?: ScoreExporter | null;
  /** The pull request's changed files (none by default). */
  files?: PullRequestInfo['files'];
  /** The analyses to run (DOM and runtime by default). */
  categories?: ('dom' | 'runtime' | 'functional' | 'visual' | 'accessibility')[];
  /** Give the page an "Open menu" button, from which an interaction scenario is derived. */
  menu?: boolean;
  /** MODEL-016: the stage deadline for model calls. */
  modelSignal?: AbortSignal;
}) {
  const browser = scriptedBrowser({ pageError: opts.pageError ?? false, menu: opts.menu ?? false });
  const engine = await createLocalEngine({
    repository: 'acme/shop',
    config: opts.config ?? configWith(),
    configVersion: 'test',
    browser,
    models: opts.models ?? {},
    clock: new ManualClock(),
    ids: new SequentialIds(),
    actor: 'local:test',
    ...(opts.tracer ? { tracer: opts.tracer } : {}),
  });
  if (opts.scores) engine.deps.scores = opts.scores;
  if (opts.fallback) engine.deps.models.reasoningFallback = opts.fallback;
  const pr: PullRequestInfo = {
    repository: 'acme/shop',
    number: 6,
    title: opts.title ?? 'Sale button',
    body: opts.body ?? 'Adds a button for the sale.',
    labels: [],
    author: 'dev-ada',
    baseRef: 'main',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    isFork: false,
    isDraft: false,
    files: opts.files ?? [],
  };
  const outcome = await engine.review({
    pr,
    deployments: {
      production: { environment: 'production', url: 'https://app.example.com', provider: 'static', deploymentId: 'p', sha: 'a'.repeat(40), source: 'test', readyAt: null },
      preview: { environment: 'preview', url: 'https://preview.example.com', provider: 'static', deploymentId: 'v', sha: 'b'.repeat(40), source: 'test', readyAt: null },
    },
    only: { categories: opts.categories ?? ['dom', 'runtime'] },
    ...(opts.modelSignal ? { modelSignal: opts.modelSignal } : {}),
  });
  return { engine, outcome, browser };
}

/** A reasoning model that classifies every observation it is sent as unintended, and records what it saw. */
export function classifier(
  name = 'scripted-reasoner',
  provider = 'scripted',
  usage = { inputTokens: 200, outputTokens: 40 },
): { model: ModelProvider & { requests: ModelRequest[] }; sent: () => string[] } {
  const requests: ModelRequest[] = [];
  const text = (r: ModelRequest) =>
    r.messages
      .flatMap((m) => m.content)
      .map((c) => (c.type === 'text' ? c.text : ''))
      .join('\n');
  const model = {
    provider,
    model: name,
    requests,
    async complete(request: ModelRequest) {
      requests.push(request);
      if (request.system.includes('state what this pull request intends'))
        return { text: JSON.stringify({ summary: 'Adds a button.', items: [], uncertainty: { level: 'low', reasons: [] } }), model: name, usage: { inputTokens: 100, outputTokens: 20 } };
      const ids = [...text(request).matchAll(/"id": "(O-\d+)"/g)].map((m) => m[1]!);
      return {
        text: JSON.stringify({
          proposals: ids.map((id) => ({
            observationId: id,
            classification: 'unintended_change',
            severity: 'medium',
            confidence: 0.8,
            intentRef: null,
            explanation: 'Not described.',
            recommendedAction: 'Check it.',
            evidenceRefs: [],
          })),
        }),
        model: name,
        usage,
      };
    },
    async probe() {
      return { reachable: true, modelFound: true, imageInput: false, jsonOutput: true, detail: '' };
    },
  };
  return { model, sent: () => requests.map(text) };
}
