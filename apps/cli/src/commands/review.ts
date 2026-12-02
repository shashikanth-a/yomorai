import { writeFileSync } from 'node:fs';
import type { Command } from 'commander';
import { nothingCompared, TERMINAL_STATES, YomoraiError, type Finding, type ReviewEvent, type ReviewReport } from '@yomorai/schemas';
import { CliExit, EXIT } from '../io.ts';
import { loadReporting } from '../optional.ts';
import { readGit } from '../git.ts';
import { failingFindings, list, parseScope, runLocalReview, type StageEvent } from '../local.ts';
import { abs, assertRepository, dataDirFor, findConfigFile, readConfigFile, readProject } from '../project.ts';
import { resolveRemote } from '../remote.ts';
import { countByClassification, findingsText, reportHtml, reportText, spendText } from '../render.ts';
import type { Ctx, RemoteFlags } from './context.ts';

interface ReviewFlags extends RemoteFlags {
  production?: string;
  preview?: string;
  pr?: string;
  repo?: string;
  categories?: string;
  routes?: string;
  viewports?: string;
  config?: string;
  dataDir?: string;
  models: boolean;
  json?: boolean;
  html?: string;
  trace?: boolean;
}

function prNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new YomoraiError('invalid_input', '--pr takes a pull request number, got "' + value + '".');
  return n;
}

/**
 * CLI-004, CLI-007: the exit code of `review`. A review that did not finish exits 3. With a report, the code the
 * printed report states (`exitCodeFor` in packages/reporting). Without one (the remote API may omit it), whether
 * anything was compared is unknown, so the review exits by its blocking findings alone, as before.
 */
export async function reviewExitCode(finished: boolean, report: ReviewReport | null | undefined, blocking: boolean): Promise<number> {
  return exitFromReport(finished, report, blocking, (await loadReporting()).exitCodeFor);
}

/** `reviewExitCode` with the report's own rule passed in; without the reporting package, the same rule from schemas. */
export function exitFromReport(finished: boolean, report: ReviewReport | null | undefined, blocking: boolean, exitCodeFor: ((report: ReviewReport) => { code: number }) | null): number {
  if (!finished) return EXIT.incomplete;
  if (!report) return blocking ? EXIT.findings : EXIT.ok;
  if (exitCodeFor) return exitCodeFor(report).code;
  if (blocking || report.conclusion === 'failure') return EXIT.findings;
  return nothingCompared(report) ? EXIT.incomplete : EXIT.ok;
}

export function registerReview(program: Command, ctx: Ctx): void {
  program
    .command('review')
    .description('Review a preview deployment against production (locally, or on a deployment with --remote)')
    .option('--production <url>', 'production URL (required for a local review)')
    .option('--preview <url>', 'preview URL (required for a local review)')
    .option('--pr <number>', 'pull request to read intent from (needs GITHUB_TOKEN locally; required with --remote)')
    .option('--repo <owner/name>', 'repository; defaults to the linked project')
    .option('--categories <list>', 'only these categories: visual,dom,accessibility,functional,performance,runtime')
    .option('--routes <list>', 'only these routes, e.g. /,/pricing')
    .option('--viewports <list>', 'only these viewport profiles, e.g. desktop-1440,mobile-390')
    .option('--config <path>', 'configuration file (default: yomorai.config.yaml in the working directory)')
    .option('--data-dir <dir>', 'where local reviews and evidence are kept (default: .yomorai/data)')
    .option('--no-models', 'do not call any model; deterministic analysis only')
    .option('--html <file>', 'also write the report as an HTML file')
    .option('--trace', 'export a trace to the destination configured in the environment')
    .option('--remote', 'submit the review to the configured deployment and follow it')
    .option('--url <deployment>', 'deployment URL for --remote (default: YOMORAI_URL or the linked project)')
    .option('--json', 'machine-readable output')
    .addHelpText('after', '\nExit codes: 0 no blocking findings, 1 blocking findings, 2 configuration or authorization error, 3 incomplete review.')
    .action(async (flags: ReviewFlags) => {
      const code = flags.remote ? await remoteReview(ctx, flags) : await localReview(ctx, flags);
      if (code !== EXIT.ok) throw new CliExit(code);
    });
}

async function localReview({ io, out }: Ctx, flags: ReviewFlags): Promise<number> {
  if (!flags.production || !flags.preview) throw new YomoraiError('invalid_input', 'A local review needs --production <url> and --preview <url>.');
  const configPath = findConfigFile(io, flags.config);
  const loaded = configPath ? await readConfigFile(configPath) : null;
  // CLI-010: named after the repository, branch and head commit git reports, not `local/review` and `#0`.
  const git = await readGit(io.cwd);
  const repository = flags.repo ? assertRepository(flags.repo) : (readProject(io).repository ?? (git.repositoryFrom === 'remote' ? git.repository : undefined));
  const pr = prNumber(flags.pr);
  const onStage = (e: StageEvent) => out.err('[' + e.stage + '] ' + e.status + (e.errorCode ? ' ' + e.errorCode : '') + (e.message ? ' - ' + e.message : ''));
  const result = await runLocalReview({
    io,
    productionUrl: flags.production,
    previewUrl: flags.preview,
    loaded,
    ...(repository ? { repository } : {}),
    git,
    dataDir: dataDirFor(io, flags.dataDir),
    ...(pr !== undefined ? { prNumber: pr } : {}),
    scope: { categories: list(flags.categories), routes: list(flags.routes), viewports: list(flags.viewports) },
    noModels: !flags.models,
    trace: Boolean(flags.trace),
    onStage,
  });
  const failOn = loaded?.config.report.failOn ?? 'high';
  const failing = result.status === 'succeeded' ? failingFindings(result.findings, failOn) : [];
  const exitCode = await reviewExitCode(result.status === 'succeeded', result.report, failing.length > 0);

  if (flags.html && result.report) {
    const { html, full } = await reportHtml(result.report);
    writeFileSync(abs(io, flags.html), html);
    out.err('Wrote ' + abs(io, flags.html) + (full ? '' : ' (plain summary: the HTML report renderer is not installed)'));
  }
  if (flags.json) {
    out.json({
      mode: 'local',
      reviewId: result.reviewId,
      repository: result.repository,
      branch: git.branch,
      commit: { author: git.author, subject: git.subject },
      status: result.status,
      state: result.review?.state ?? null,
      exitCode,
      failedStage: result.failedStage,
      errorCode: result.errorCode,
      reason: result.reason,
      conclusion: result.report?.conclusion ?? null,
      partial: result.report?.partial ?? null,
      partialReasons: result.report?.partialReasons ?? [],
      failOn,
      categories: result.report?.categories ?? {},
      intent: { source: result.intentSource, uncertainty: result.report?.intent?.uncertainty.level ?? null },
      findings: result.findings,
      failingFindingIds: failing.map((f) => f.id),
      evidenceGaps: result.report?.evidenceGaps ?? [],
      allowlisted: result.allowlisted,
      notes: result.notes,
      costUsd: result.report?.costUsd ?? null,
      spend: result.spend,
    });
    return exitCode;
  }
  for (const note of result.notes) out.err('note: ' + note);
  if (result.status !== 'succeeded') {
    out.out(
      'Review ' +
        (result.reviewId ?? '(not created)') +
        ' is incomplete: ' +
        result.status +
        (result.failedStage ? ' at stage ' + result.failedStage : '') +
        (result.reason ? ' - ' + result.reason : ''),
    );
    return exitCode;
  }
  // CLI-010: what was reviewed, as git names it.
  const named = [git.branch, git.subject].filter(Boolean).join(': ');
  if (named) out.out(result.repository + ' · ' + named + (git.author ? ' · by ' + git.author : ''));
  if (result.report) out.out(await reportText(result.report));
  out.out('');
  out.out(
    'Review ' +
      result.reviewId +
      ': ' +
      (failing.length ? failing.length + ' finding(s) at or above "' + failOn + '" are regressions or unintended changes.' : 'no regression or unintended change at or above "' + failOn + '".'),
  );
  if (result.report?.partial) out.out('The review is partial: ' + result.report.partialReasons.join('; '));
  // BUDGET-008: what the review cost, by category and model, as an estimate at the dated price table.
  if (result.spend) out.out(spendText(result.spend));
  out.out('Details: yomorai findings ' + result.reviewId);
  return exitCode;
}

async function remoteReview({ io, out }: Ctx, flags: ReviewFlags): Promise<number> {
  const repository = assertRepository(flags.repo ?? readProject(io).repository ?? '');
  const pr = prNumber(flags.pr);
  if (pr === undefined) throw new YomoraiError('invalid_input', 'A remote review needs --pr <number>.');
  const scope = parseScope({ categories: list(flags.categories), routes: list(flags.routes) }, null);
  const viewports = list(flags.viewports);
  const client = resolveRemote(io, flags);
  const started = await client.startReview(repository, {
    prNumber: pr,
    ...(flags.production ? { productionUrl: flags.production } : {}),
    ...(flags.preview ? { previewUrl: flags.preview } : {}),
    ...(scope.categories ? { categories: scope.categories } : {}),
    ...(scope.routes ? { routes: scope.routes } : {}),
    ...(viewports ? { viewports } : {}),
  });
  out.err('Review ' + started.reviewId + (started.created ? ' created' : ' already exists') + ' on ' + client.baseUrl + ': ' + started.state);
  const onEvent = (e: ReviewEvent) => {
    if (e.type === 'stage') out.err('[' + e.stage + '] ' + e.status + (e.errorCode ? ' ' + e.errorCode : ''));
    else if (e.type === 'review') out.err('state: ' + e.review.state);
  };
  const detail = await client.followReview(started.reviewId, { onEvent });
  const state = detail.review.state;
  const findings: Finding[] = TERMINAL_STATES.includes(state) ? await client.findings(started.reviewId) : [];
  const exitCode = await reviewExitCode(state === 'succeeded', detail.report, (detail.report?.conclusion ?? detail.summary.conclusion) === 'failure');
  const failedStage = detail.review.failure?.stage ?? null;
  if (flags.html && detail.report) writeFileSync(abs(io, flags.html), (await reportHtml(detail.report)).html);
  if (flags.json) {
    out.json({
      mode: 'remote',
      deployment: client.baseUrl,
      reviewId: started.reviewId,
      repository,
      status: state === 'succeeded' ? 'succeeded' : TERMINAL_STATES.includes(state) ? 'failed' : 'waiting',
      state,
      exitCode,
      failedStage,
      errorCode: detail.review.failure?.code ?? null,
      reason: detail.review.failure?.message ?? detail.review.cancelReason ?? null,
      conclusion: detail.report?.conclusion ?? null,
      partial: detail.review.partial,
      categories: detail.report?.categories ?? {},
      findings,
      evidenceGaps: detail.evidenceGaps,
    });
    return exitCode;
  }
  if (state === 'pending_approval')
    out.out(
      'Review ' +
        started.reviewId +
        ' is waiting for approval; nothing has run. A maintainer can approve it with: yomorai approve ' +
        started.reviewId +
        ' --sha ' +
        detail.review.target.headSha +
        ' --remote',
    );
  else if (state !== 'succeeded')
    out.out(
      'Review ' +
        started.reviewId +
        ' is incomplete: ' +
        state +
        (failedStage ? ' at stage ' + failedStage : '') +
        (detail.review.failure ? ' - ' + detail.review.failure.code + ': ' + detail.review.failure.message : ''),
    );
  else {
    out.out(detail.report ? await reportText(detail.report) : findingsText(findings));
    const counts = Object.entries(countByClassification(findings))
      .map(([k, n]) => n + ' ' + k)
      .join(', ');
    out.out('\nReview ' + started.reviewId + ': conclusion ' + (detail.report?.conclusion ?? 'unknown') + (counts ? ' (' + counts + ')' : ''));
    // BUDGET-008: the cost summary, from a deployment that serves it.
    const spend = await client.reviewSpend(started.reviewId).catch(() => null);
    if (spend) out.out(spendText(spend));
  }
  return exitCode;
}
