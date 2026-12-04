/**
 * The critical path to the verdict of a Cloudflare review, replayed in virtual time (VERIFY-009).
 *
 * A 14-scenario review runs through the Workflow's step orchestration (`runReviewSteps`, as `workflow.ts` wires it)
 * over the real engine, with every storage, coordination and ledger call (D1, R2, Durable Objects in production)
 * delayed by a fixed latency, and model calls, browser executions and the session release by the durations measured
 * on the deployment. Time is virtual: a delay resolves when nothing else can run, so a replay takes a fraction of a
 * second and its numbers are exact, whatever the machine's load.
 *
 * With model and browser time set to zero, the simulated time to the verdict divided by the latency is the number of
 * round trips the review waits for one after another before its verdict is published.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { SequentialIds, type ModelProvider, type ModelRequest } from '@yomorai/core';
import { YomoraiError } from '@yomorai/schemas';
import { runReview, type EngineDeps } from '@yomorai/engine';
import type { ReviewInput } from '@yomorai/engine';
import type { PullRequestInfo, Scenario, StageName } from '@yomorai/schemas';
import { createLocalEngine } from '../../packages/adapters-node/src/local.ts';
import { runReviewSteps, type ReviewSteps, type StepRuntime } from '../../apps/worker/src/review-steps.ts';
import { configWith, scriptedBrowser } from '../acceptance/scripted-review.ts';

/** Virtual time: `delay` resolves, in time order, only once every other piece of work is waiting too. */
export class VirtualTime {
  now = Date.parse('2026-12-01T10:00:00.000Z');
  private timers: { at: number; seq: number; resolve: () => void }[] = [];
  private seq = 0;

  delay(ms: number): Promise<void> {
    return new Promise((resolve) => this.timers.push({ at: this.now + Math.max(0, ms), seq: this.seq++, resolve }));
  }

  /** Runs `work` to completion, advancing time whenever everything is waiting. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    let done = false;
    let result: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
    void work().then(
      (value) => ((done = true), (result = { ok: true, value })),
      (error: unknown) => ((done = true), (result = { ok: false, error })),
    );
    for (;;) {
      // Several turns of the event loop: whatever is ready runs before time moves.
      for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
      if (done) break;
      if (!this.timers.length) throw new Error('the replay is stuck: nothing is waiting on time');
      this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const at = this.timers[0]!.at;
      this.now = at;
      while (this.timers.length && this.timers[0]!.at === at) this.timers.shift()!.resolve();
    }
    if (!result!.ok) throw result!.error;
    return result!.value;
  }
}

export interface ReplayTimings {
  /** Each storage (D1, R2), coordinator, ledger or publication call. */
  callMs: number;
  /** A Workflow step's dispatch, before its work starts. */
  stepMs: number;
  intentMs: number;
  /** A classification call: this much, plus `classifyPerObservationMs` for each difference it is sent. */
  classifyMs: number;
  classifyPerObservationMs: number;
  /** Linker calls, by scenario in turn. */
  linkMs: number[];
  executionMs: number;
  releaseMs: number;
}

/** Durations measured on the deployment (14-scenario review; model calls of the last release). */
export const MEASURED: ReplayTimings = { callMs: 250, stepMs: 250, intentMs: 4900, classifyMs: 8400, classifyPerObservationMs: 0, linkMs: [2500, 3800], executionMs: 6000, releaseMs: 6000 };
/** Only round trips take time: the simulated time to the verdict counts the sequential round trips. */
export const ROUND_TRIPS: ReplayTimings = { callMs: 250, stepMs: 250, intentMs: 0, classifyMs: 0, classifyPerObservationMs: 0, linkMs: [0], executionMs: 0, releaseMs: 0 };

export interface ReplayOptions {
  /** Routes whose preview differs from production (in both viewports): one difference each, for the models. */
  changedRoutes?: string[];
  /** Each linker call as it starts, with the findings it is about; and when each classification batch answered. */
  onLink?: (findingIds: string[], atMs: number) => void;
  onClassified?: (observations: number, atMs: number) => void;
  /** The intent model's reply, when not a valid one. */
  intentReply?: string;
  /** Leave the intent call to the intent stage, as a host without an intent step does. */
  noIntentStep?: boolean;
  /** The bound on model calls in flight at once (`models.maxConcurrentCalls`, MODEL-007). */
  maxConcurrentCalls?: number;
  /** Wraps the budget ledger (a tighter budget, a record of the reservations). */
  ledger?: (ledger: EngineDeps['ledger']) => EngineDeps['ledger'];
  /**
   * Test candidates another step records while classification runs (as `generate_tests` of a retried or concurrent
   * run would): the count is stored when the first classification batch answers.
   */
  testsDuringClassify?: number;
  /** The review is cancelled before the Workflow starts. */
  cancelled?: boolean;
  /** The intent step's own work fails every time (a storage error, not the model's answer). */
  intentStepFails?: boolean;
  /** Preview also adds a paragraph with this text on /search (a second difference in its scenarios). */
  secondDifference?: string;
  /** The intent model states this change (scoped to /search's DOM), and the classifier cites it as intended. */
  statedChange?: string;
  /** Classification calls about more differences than this find the model unavailable (MODEL-016). */
  classifyUnavailableAbove?: number;
}

export interface ReplayResult {
  /** Simulated time from the start of the Workflow to the verdict's publication. */
  verdictMs: number;
  /** Round trips (storage, coordinator, ledger and publication calls) by Workflow step. */
  callsByStep: Record<string, number>;
  /** When each step started and ended, relative to the start. */
  steps: { name: string; startMs: number; endMs: number }[];
  /** What was published, in order: the verdict's conclusion and findings, for identical results across versions. */
  published: {
    kind: string;
    conclusion: string;
    partialReasons: string[];
    testCandidates: number;
    findings: { id: string; classification: string; severity: string; rules: string[] }[];
  }[];
  status: string;
  /** Model calls made, by task. */
  modelCalls: { intent: number; classify: number; link: number };
  /** The stored model I/O records: their evidence ids, with the task each was for, in id order (LIFE-014). */
  modelIo: { id: string; checkpoint: string }[];
}

export const ROUTES = ['/', '/products', '/cart', '/checkout', '/account', '/search', '/help'];

/** A model that answers intent inference, classification and link proposals, each after its measured duration. */
function scriptedModel(vt: VirtualTime, t: ReplayTimings, o: ReplayOptions, start: number, calls: ReplayResult['modelCalls']): ModelProvider {
  let links = 0;
  const text = (r: ModelRequest) =>
    r.messages
      .flatMap((m) => m.content)
      .map((c) => (c.type === 'text' ? c.text : ''))
      .join('\n');
  return {
    provider: 'scripted',
    model: 'scripted-reasoner',
    async complete(request: ModelRequest) {
      if (request.system.includes('state what this pull request intends')) {
        calls.intent++;
        await vt.delay(t.intentMs);
        const items = o.statedChange
          ? [{ kind: 'expected_visual_change', statement: o.statedChange + '.', basis: 'description', quote: o.statedChange, routes: ['/search'], components: [], categories: ['dom'] }]
          : [];
        return {
          text: o.intentReply ?? JSON.stringify({ summary: 'Adds a sale button.', items, uncertainty: { level: 'low', reasons: [] } }),
          model: 'scripted-reasoner',
          usage: { inputTokens: 900, outputTokens: 300 },
        };
      }
      if (request.system.includes('intent item of the pull request calls for')) {
        calls.link++;
        o.onLink?.(
          [...text(request).matchAll(/"findingId": "(F-\d+)"/g)].map((m) => m[1]!),
          vt.now - start,
        );
        await vt.delay(t.linkMs[links++ % t.linkMs.length]!);
        return { text: JSON.stringify({ links: [] }), model: 'scripted-reasoner', usage: { inputTokens: 600, outputTokens: 20 } };
      }
      calls.classify++;
      const ids = [...text(request).matchAll(/"id": "(O-\d+)"/g)].map((m) => m[1]!);
      await vt.delay(t.classifyMs + t.classifyPerObservationMs * ids.length);
      if (o.classifyUnavailableAbove !== undefined && ids.length > o.classifyUnavailableAbove) throw new YomoraiError('model_unavailable', 'The classifier did not answer.');
      o.onClassified?.(ids.length, vt.now - start);
      // The stated change's item, and the second difference (the added paragraph's structure change), which the
      // classifier says it intends.
      const itemId = o.statedChange
        ? ([
            ...text(request)
              .slice(0, text(request).indexOf(o.statedChange))
              .matchAll(/"id": "(I-\d+)"/g),
          ].at(-1)?.[1] ?? null)
        : null;
      const cited = new Set(o.secondDifference ? [...text(request).matchAll(/"id": "(O-\d+)",\n\s*"category": "[a-z]+",\n\s*"kind": "structure_change"/g)].map((m) => m[1]!) : []);
      return {
        text: JSON.stringify({
          proposals: ids.map((id) => ({
            observationId: id,
            classification: itemId && cited.has(id) ? 'intended_change' : 'unintended_change',
            severity: 'medium',
            confidence: 0.8,
            intentRef: itemId && cited.has(id) ? itemId : null,
            explanation: 'Not described.',
            recommendedAction: 'Check it.',
            evidenceRefs: [],
          })),
        }),
        model: 'scripted-reasoner',
        usage: { inputTokens: 4000, outputTokens: 1554 },
      };
    },
    async probe() {
      return { reachable: true, modelFound: true, imageInput: false, jsonOutput: true, detail: '' };
    },
  };
}

/** Every method of `port` that returns a promise waits `ms` first, and is counted under the current step. */
function delayed<T extends object>(port: T, vt: VirtualTime, ms: number, count: () => void): T {
  return new Proxy(port, {
    get(target, key, receiver) {
      const v = Reflect.get(target, key, receiver) as unknown;
      if (typeof v !== 'function') return v;
      return async (...args: unknown[]) => {
        count();
        await vt.delay(ms);
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

/** WebCrypto's digest finishes off the event loop; in a replay it resolves at once, so time cannot move under it. */
function withImmediateDigest<T>(run: () => Promise<T>): Promise<T> {
  const subtle = crypto.subtle;
  const original = subtle.digest.bind(subtle);
  (subtle as { digest: unknown }).digest = async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
    const name = typeof algorithm === 'string' ? algorithm : algorithm.name;
    if (name.toUpperCase() !== 'SHA-256') return original(algorithm, data);
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const out = createHash('sha256').update(bytes).digest();
    return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
  };
  return run().finally(() => ((subtle as { digest: unknown }).digest = original));
}

/** Replays one review through the Workflow's steps and returns its critical-path numbers. */
export async function replayReview(t: ReplayTimings, o: ReplayOptions = {}): Promise<ReplayResult> {
  return withImmediateDigest(async () => {
    const vt = new VirtualTime();
    const start = vt.now;
    const stepOf = new AsyncLocalStorage<string>();
    const callsByStep: Record<string, number> = {};
    const count = () => {
      const s = stepOf.getStore() ?? 'workflow';
      callsByStep[s] = (callsByStep[s] ?? 0) + 1;
    };
    let verdictAt: number | null = null;
    const published: ReplayResult['published'] = [];
    const browser = scriptedBrowser();
    const config = configWith({
      routes: { framework: 'none', discover: [], include: ROUTES.map((path) => ({ path, critical: true })) },
      defaultViewports: ['desktop-1440', 'mobile-390'],
      ...(o.maxConcurrentCalls ? { models: { maxConcurrentCalls: o.maxConcurrentCalls } } : {}),
    });
    const modelCalls = { intent: 0, classify: 0, link: 0 };
    let reviewOf = '';
    let recordTests: (() => Promise<void>) | null = null;
    const model = scriptedModel(
      vt,
      t,
      {
        ...o,
        onClassified: (n, at) => {
          o.onClassified?.(n, at);
          const record = recordTests;
          recordTests = null;
          if (record) void record();
        },
      },
      start,
      modelCalls,
    );
    const changed = new Set(o.changedRoutes ?? ['/']);
    const engine = await createLocalEngine({
      repository: 'acme/shop',
      config,
      configVersion: 'test',
      browser: {
        ...browser,
        async execute(req) {
          await vt.delay(t.executionMs);
          // An unchanged route's preview is the production page.
          const r = await browser.execute(changed.has(req.scenario.route) ? req : { ...req, environment: 'production' });
          if (o.secondDifference && req.environment === 'preview' && req.scenario.route === '/search') {
            const [c] = r.checkpoints;
            const nodes = c!.dom!.nodes;
            const p = { ...nodes[1]!, id: 9, text: o.secondDifference, attrs: { class: 'sale-end' }, path: 'html>p:9', box: { x: 0, y: 400, width: 300, height: 30 } };
            return { ...r, environment: req.environment, checkpoints: [{ ...c!, dom: { ...c!.dom!, nodes: [...nodes, p] } }] };
          }
          return { ...r, environment: req.environment };
        },
      },
      models: { reasoning: model, linker: model },
      clock: { now: () => vt.now },
      ids: new SequentialIds(),
      actor: 'local:test',
      executionPool: 16,
      publish: async (p) => {
        const kind = p.interim ? 'interim' : p.enrichment ? 'enrichment' : 'verdict';
        if (kind === 'verdict') verdictAt ??= vt.now;
        published.push({
          kind,
          conclusion: p.report.conclusion,
          partialReasons: p.report.partialReasons,
          testCandidates: p.report.testCandidates ?? 0,
          findings: p.report.findings.map((f) => ({ id: f.id, classification: f.classification, severity: f.severity, rules: [...f.gate.rules] })),
        });
      },
    });
    const pr: PullRequestInfo = {
      repository: 'acme/shop',
      number: 6,
      title: 'Sale button',
      body: 'Adds a button for the sale.',
      labels: [],
      author: 'dev-ada',
      baseRef: 'main',
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      isFork: false,
      isDraft: false,
      files: [],
    };
    const created = engine.coordinator.requestReview({
      pr: { number: pr.number, headSha: pr.headSha, baseSha: pr.baseSha, baseRef: pr.baseRef, author: pr.author, title: pr.title, isFork: false, isDraft: false, labels: [], seq: 1 },
      actor: 'local:test',
      permission: 'admin',
      trigger: 'cli',
    });
    if (!created.ok) throw new Error('could not create the review: ' + created.reason);
    if (engine.coordinator.getReview(created.reviewId)!.state === 'pending_approval')
      engine.coordinator.approve({ prNumber: pr.number, sha: pr.headSha, actor: 'local:test', permission: 'admin', channel: 'cli' });
    engine.coordinator.startExecution(created.reviewId);
    const r = engine.coordinator.getReview(created.reviewId)!;
    reviewOf = r.id;
    if (o.cancelled) engine.coordinator.cancel({ reviewId: r.id, reason: 'pull_request_closed', actor: { type: 'system', id: 'test' } });
    if (o.testsDuringClassify !== undefined) {
      const count = o.testsDuringClassify;
      recordTests = () => engine.deps.store.put(reviewOf, 'generate_tests', { count });
    }
    const input: ReviewInput = {
      reviewId: r.id,
      traceId: r.traceId,
      target: r.target,
      pr,
      config,
      isFork: false,
      files: {},
      deployments: {
        production: { environment: 'production', url: 'https://app.example.com', provider: 'static', deploymentId: 'p', sha: 'a'.repeat(40), source: 'test', readyAt: null },
        preview: { environment: 'preview', url: 'https://preview.example.com', provider: 'static', deploymentId: 'v', sha: 'b'.repeat(40), source: 'test', readyAt: null },
      },
      only: { categories: ['dom', 'runtime'] },
    };
    const raw = engine.deps;
    const deps: EngineDeps = {
      ...raw,
      store: delayed(raw.store, vt, t.callMs, count),
      blobs: delayed(raw.blobs, vt, t.callMs, count),
      ledger: delayed(o.ledger ? o.ledger(raw.ledger) : raw.ledger, vt, t.callMs, count),
      coordinator: delayed(raw.coordinator, vt, t.callMs, count),
      publish: async (p) => {
        count();
        await vt.delay(t.callMs);
        return raw.publish(p);
      },
      sleep: (ms) => vt.delay(ms),
    };
    const run = (opts: Parameters<typeof runReview>[2]) => runReview(deps, input, opts);
    const steps: ReplayResult['steps'] = [];
    // Each step is retried as Workflows retries it: up to `limit` more times, waiting `delay` (doubled each time when
    // exponential) between attempts.
    const delayMs = (delay: string) => {
      const [n, unit] = delay.split(' ');
      return Number(n) * (unit!.startsWith('second') ? 1000 : unit!.startsWith('minute') ? 60_000 : 1);
    };
    const runtime: StepRuntime = {
      do: async (name, config, work) => {
        const startMs = vt.now - start;
        await vt.delay(t.stepMs);
        for (let attempt = 0; ; attempt++) {
          try {
            const out = await stepOf.run(name, work);
            steps.push({ name, startMs, endMs: vt.now - start });
            return out;
          } catch (error) {
            if (attempt >= config.retries.limit) {
              steps.push({ name, startMs, endMs: vt.now - start });
              throw error;
            }
            const base = delayMs(config.retries.delay);
            await vt.delay(config.retries.backoff === 'exponential' ? base * 2 ** attempt : config.retries.backoff === 'linear' ? base * (attempt + 1) : base);
          }
        }
      },
      sleep: (_name, ms) => vt.delay(ms),
    };
    const reviewSteps: ReviewSteps = {
      probeDeployments: async () => (await vt.delay(t.callMs), { ready: true }),
      runUntil: async (stage: StageName) => run({ until: stage }),
      ...(o.noIntentStep
        ? {}
        : {
            runIntent: async () => {
              if (o.intentStepFails) throw new Error('storage unavailable');
              return run({ intent: true });
            },
          }),
      runPerformance: async () => run({ performance: true }),
      runVision: async () => run({ vision: true }),
      planned: async () => {
        const o = await run({ until: 'plan_scenarios' });
        return { scenarios: o.planned ?? [], maxScenarios: config.budgets.limits.maxScenarios, maxDerivedPerRoute: config.budgets.limits.maxDerivedPerRoute, status: o.status };
      },
      runBatch: async (name: string, scenarios: Scenario[]) => {
        const o = await run({ batch: { scenarios, generation: 'batch:' + name } });
        return { derived: o.derived ?? {}, ranDerived: o.ranDerived ?? [] };
      },
      chooseDerived: () => [],
      sureDerived: () => [],
      now: () => vt.now,
      maxParallelBatches: 8,
      releaseBrowsers: async () => vt.delay(t.releaseMs),
    };
    const outcome = await vt.run(() => runReviewSteps(runtime, reviewSteps));
    const modelIo = (await raw.store.listEvidence(r.id))
      .filter((e) => e.kind === 'model_io')
      .map((e) => ({ id: e.id, checkpoint: e.metadata.checkpoint }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    await engine.close();
    return { verdictMs: (verdictAt ?? Number.NaN) - start, callsByStep, steps, published, status: outcome.status, modelCalls, modelIo };
  });
}
