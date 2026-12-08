/**
 * Review latency benchmark (VERIFY-009): the reference review, 3 routes × 2 viewports of the sample
 * application (the `visual-regression` variant against the baseline), run locally with the real engine,
 * real browser and the authored fixture model. Records wall time per stage and in total, with the commit.
 *
 *   tsx verification/benchmarks/latency.ts [--runs 3] [--out verification/reports/latency.json] [--reference <file>]
 *
 * Exits 1 when the median total exceeds 60 seconds, or (VERIFY-016) exceeds the reference's total by more than 20%. The
 * reference is the same benchmark of the last release, run on the same machine in the same job: hosted runners
 * differ by more than 20% from night to night, so a result from another night measures the runner, not the code.
 * A reference that was asked for and is missing fails the run: an unmeasured comparison is not a pass.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createTracer, type SpanRecord } from '@yomorai/telemetry';
import { localChromiumProvider } from '../../packages/adapters-node/src/browser.ts';
import { fixtureModel } from '../e2e/fixture-model.ts';
import { reviewVariant } from '../e2e/review.ts';

export const LIMIT_MS = 60_000;
export const REGRESSION = 1.2;
const ROUTES = ['/', '/products', '/checkout'];
const VIEWPORTS = ['desktop-1440', 'mobile-390'];

export interface LatencyResult {
  commit: string;
  date: string;
  review: string;
  runs: number;
  totalMs: number;
  totalsMs: number[];
  stagesMs: Record<string, number>;
  executions: number;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};

type Reference = Pick<LatencyResult, 'totalMs' | 'commit'>;

/**
 * Pass/fail against the nightly thresholds, with the reason. `reference` is the last release measured on the same
 * runner; `undefined` means none was asked for, `null` that one was asked for and not measured.
 */
export function judge(result: Pick<LatencyResult, 'totalMs'>, reference?: Reference | null): { ok: boolean; reason: string } {
  const total = 'total ' + Math.round(result.totalMs) + ' ms';
  if (result.totalMs > LIMIT_MS) return { ok: false, reason: total + ' exceeds ' + LIMIT_MS + ' ms' };
  if (reference === null) return { ok: false, reason: total + ', but the reference run on this runner was not measured, so no comparison was made' };
  if (!reference) return { ok: true, reason: total };
  const ref = 'the reference ' + reference.commit.slice(0, 7) + ' on this runner (' + Math.round(reference.totalMs) + ' ms)';
  if (result.totalMs > reference.totalMs * REGRESSION) return { ok: false, reason: total + ' exceeds ' + ref + ' by more than 20%' };
  return { ok: true, reason: total + ' (' + ref + ')' };
}

/** Reads a reference result; `null` when the file is missing or is not a measurement. */
export function readReference(text: string | null): Reference | null {
  if (text === null) return null;
  try {
    const r = JSON.parse(text) as Partial<LatencyResult>;
    return typeof r.totalMs === 'number' && Number.isFinite(r.totalMs) && r.totalMs > 0 && typeof r.commit === 'string' ? { totalMs: r.totalMs, commit: r.commit } : null;
  } catch {
    return null;
  }
}

export async function runBenchmark(runs: number): Promise<LatencyResult> {
  const totals: number[] = [];
  const stageRuns: Record<string, number[]> = {};
  let executions = 0;
  const browser = localChromiumProvider();
  try {
    for (let i = 0; i < runs; i++) {
      const spans: SpanRecord[] = [];
      const tracer = createTracer({ exporter: { export: async (b) => void spans.push(...b) }, batchSize: 1_000_000 });
      const r = await reviewVariant('visual-regression', {
        browser,
        tracer,
        models: { reasoning: fixtureModel('visual-regression') },
        only: { routes: ROUTES, viewports: VIEWPORTS },
        config: { defaultViewports: VIEWPORTS },
      });
      try {
        if (r.outcome.status !== 'succeeded') throw new Error('the reference review did not succeed: ' + r.outcome.reason);
        await tracer.flush();
        const root = spans.find((s) => s.parentSpanId === null && s.name.startsWith('review '));
        if (!root) throw new Error('no review span was recorded');
        totals.push(root.endTimeMs - root.startTimeMs);
        for (const s of spans.filter((x) => x.name.startsWith('stage:'))) (stageRuns[s.name.slice(6)] ??= []).push(s.endTimeMs - s.startTimeMs);
        executions = spans.filter((s) => s.name.startsWith('browser: ')).length;
      } finally {
        await r.close();
      }
    }
  } finally {
    await browser.close();
  }
  let commit = 'unknown';
  try {
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    /* not a checkout */
  }
  return {
    commit,
    date: new Date().toISOString(),
    review: 'visual-regression, ' + ROUTES.length + ' routes x ' + VIEWPORTS.length + ' viewports',
    runs,
    totalMs: median(totals),
    totalsMs: totals,
    stagesMs: Object.fromEntries(Object.entries(stageRuns).map(([k, v]) => [k, Math.round(median(v))])),
    executions,
  };
}

const arg = (name: string) => {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

if (import.meta.url === 'file://' + process.argv[1]) {
  const result = await runBenchmark(Number(arg('runs') ?? 3));
  const out = arg('out') ?? 'verification/reports/latency.json';
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  const referenceFile = arg('reference');
  const reference = referenceFile === undefined ? undefined : readReference(existsSync(referenceFile) ? readFileSync(referenceFile, 'utf8') : null);
  const verdict = judge(result, reference);
  console.error((verdict.ok ? 'ok   ' : 'FAIL ') + 'latency: ' + verdict.reason + '; stages ' + JSON.stringify(result.stagesMs));
  process.exit(verdict.ok ? 0 : 1);
}
