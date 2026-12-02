/**
 * The nightly evaluation (VERIFY-010, VERIFY-011, VERIFY-012, VERIFY-013, VERIFY-015).
 *
 *   node_modules/.bin/tsx verification/evals/nightly.ts [--bakeoff] [--out verification/reports/evals.json]
 *
 * - the adversarial set, with recorded replies and, with credentials, with the live model;
 * - the replay set's metrics after the gate, recorded and, with credentials, live, against the thresholds
 *   stored with the dataset;
 * - the intent-link set (CLASS-020): the refused-proposal rate per model, link precision and coverage,
 *   recorded and, with credentials, live;
 * - with --bakeoff, every candidate model and effort (live only);
 * - the judge's calibration status.
 * Live parts without credentials are reported as skipped, never as passed. Scores go to Langfuse when it
 * is configured (scores and identifiers only). Exits 1 when any part that ran failed.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scoreExporterFromEnv, scoreRecords, type Score } from '@yomorai/telemetry';
import { runAdversarialSet } from './adversarial.ts';
import { loadCandidates, runBakeoff } from './bakeoff.ts';
import { JUDGE_DIR } from './judge.ts';
import { liveProviderFromEnv } from './live.ts';
import { linkThresholdFailures, liveLinkerModel, loadLinkSet, loadLinkThresholds, recordedLinkReply, runLinkEval } from './link.ts';
import { loadReplaySet, loadThresholds, recordedReplies, runReplay, thresholdFailures } from './replay.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));

export async function nightly(env: Record<string, string | undefined>, opts: { bakeoff?: boolean } = {}) {
  const live = liveProviderFromEnv(env);
  const set = loadReplaySet();
  const thresholds = loadThresholds();
  const adversarial = { recorded: await runAdversarialSet(), live: 'skipped' in live ? { skipped: live.skipped } : await runAdversarialSet({ live: live.provider }) };
  const recordedMetrics = await runReplay(set, recordedReplies(set));
  const liveMetrics = 'skipped' in live ? null : await runReplay(set, live.provider);
  const replay = {
    recorded: { metrics: recordedMetrics, failures: thresholdFailures(recordedMetrics, thresholds) },
    live: 'skipped' in live ? { skipped: live.skipped } : { model: live.label, metrics: liveMetrics!, failures: thresholdFailures(liveMetrics!, thresholds) },
  };
  const linkSet = loadLinkSet();
  const linkThresholds = loadLinkThresholds();
  const linkRecorded = await runLinkEval(linkSet.cases, recordedLinkReply);
  // CLASS-020: the live link run asks the linker model, not the evaluation's generic one.
  const liveLinker = liveProviderFromEnv(env, liveLinkerModel(env));
  const linkLive = 'skipped' in liveLinker ? null : await runLinkEval(linkSet.cases, () => liveLinker.provider);
  const link = {
    recorded: { metrics: linkRecorded, failures: linkThresholdFailures(linkRecorded, linkThresholds) },
    live: 'skipped' in liveLinker ? { skipped: liveLinker.skipped } : { model: liveLinker.label, metrics: linkLive!, failures: linkThresholdFailures(linkLive!, linkThresholds) },
  };
  const bakeoff = opts.bakeoff
    ? await runBakeoff({
        set,
        candidates: loadCandidates(),
        thresholds,
        providerFor: (model) => {
          const l = liveProviderFromEnv(env, model);
          return 'skipped' in l ? l : l.provider;
        },
      })
    : null;
  const calibration = JSON.parse(readFileSync(join(JUDGE_DIR, 'calibration.json'), 'utf8')) as { status: string };
  const failed =
    !adversarial.recorded.passed ||
    ('passed' in adversarial.live && !adversarial.live.passed) ||
    replay.recorded.failures.length > 0 ||
    ('failures' in replay.live && (replay.live.failures?.length ?? 0) > 0) ||
    link.recorded.failures.length > 0 ||
    ('failures' in link.live && (link.live.failures?.length ?? 0) > 0);
  const scores: Score[] = [
    { name: 'eval_adversarial_agreement', value: adversarial.recorded.results.filter((r) => r.equal).length / adversarial.recorded.results.length },
    ...(recordedMetrics.regressionRecall !== null ? [{ name: 'eval_regression_recall', value: recordedMetrics.regressionRecall }] : []),
    ...(recordedMetrics.firstTrySchemaValidity !== null ? [{ name: 'eval_schema_validity', value: recordedMetrics.firstTrySchemaValidity }] : []),
    ...(linkLive?.refusedRate !== null && linkLive?.refusedRate !== undefined ? [{ name: 'eval_link_refused_rate', value: linkLive.refusedRate }] : []),
  ];
  return { generatedAt: new Date().toISOString(), adversarial, replay, link, bakeoff, judge: { calibration: calibration.status }, scores, passed: !failed };
}

async function main() {
  const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1]! : join(root, 'verification/reports/evals.json');
  const result = await nightly(process.env, { bakeoff: process.argv.includes('--bakeoff') });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  const exporter = scoreExporterFromEnv(process.env);
  if (exporter)
    await exporter
      .export(scoreRecords('eval-' + result.generatedAt.slice(0, 10).replace(/-/g, '') + '0'.repeat(24), result.scores, 'metadata_only', { run: 'nightly' }))
      .catch((e: unknown) => console.error('score export failed:', e instanceof Error ? e.message : e));
  process.stdout.write('adversarial (recorded): ' + (result.adversarial.recorded.passed ? 'pass' : 'FAIL') + '\n');
  process.stdout.write('adversarial (live): ' + ('skipped' in result.adversarial.live ? result.adversarial.live.skipped : result.adversarial.live.passed ? 'pass' : 'FAIL') + '\n');
  process.stdout.write('replay (recorded): ' + (result.replay.recorded.failures.length ? 'FAIL ' + result.replay.recorded.failures.join('; ') : 'pass') + '\n');
  process.stdout.write(
    'replay (live): ' + ('skipped' in result.replay.live ? result.replay.live.skipped : result.replay.live.failures.length ? 'FAIL ' + result.replay.live.failures.join('; ') : 'pass') + '\n',
  );
  process.stdout.write('intent links (recorded): ' + (result.link.recorded.failures.length ? 'FAIL ' + result.link.recorded.failures.join('; ') : 'pass') + '\n');
  process.stdout.write(
    'intent links (live): ' + ('skipped' in result.link.live ? result.link.live.skipped : result.link.live.failures.length ? 'FAIL ' + result.link.live.failures.join('; ') : 'pass') + '\n',
  );
  process.stdout.write('judge calibration: ' + result.judge.calibration + '\n');
  process.exit(result.passed ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void main();
