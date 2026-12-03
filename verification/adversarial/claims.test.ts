/**
 * Adversarial: no claim without execution (CLASS-007).
 *
 * Every scenario status other than `compared` is pushed through every surface
 * a person reads: the PR comment, the check run (title, summary, details), the
 * plain-text and HTML reports, the JSON report, and the CLI's `status`,
 * report text and `tests generate` output. None may say that anything passed.
 * Then the same with hostile inputs: a corrupted status value, scenario names
 * that look like verdicts, and a report so long that the comment is cut down.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { conclude } from '@yomorai/core';
import { renderCheck, renderComment, renderHtml, renderJson, renderSummary, renderText, scenarioStatusLabel } from '@yomorai/reporting';
import { ReviewReport, ScenarioStatus, type Scenario } from '@yomorai/schemas';
import { SqlMetadataStore } from '@yomorai/storage';
import { nodeSqliteDriver } from '../../packages/adapters-node/src/storage/sqlite.ts';
import { sampleFinding, sampleReport, sampleScenario } from '../../packages/reporting/src/testing.ts';
import { sampleCandidate, sampleReview } from '../../packages/storage/src/testing.ts';
import { runCli } from '../../apps/cli/src/program.ts';
import { reportText, statusText } from '../../apps/cli/src/render.ts';

const PASS = /\bpass(ed|es|ing)?\b/i;
const NOT_PASSING: ScenarioStatus[] = ScenarioStatus.options.filter((s) => s !== 'compared');

/** A report as the engine builds it: any scenario not compared makes the review partial (CLASS-007, GH-001). */
function engineReport(scenarios: Scenario[], findings = [] as ReturnType<typeof sampleFinding>[]): ReviewReport {
  const notCompared = scenarios.filter((s) => s.status !== 'compared').length;
  const partial = notCompared > 0;
  return ReviewReport.parse(
    sampleReport({
      scenarios,
      findings,
      partial,
      partialReasons: partial ? [notCompared + ' scenario(s) did not run in both environments'] : [],
      conclusion: conclude(findings, { failOn: 'high', partial }),
      categories: { functional: { status: partial ? 'partial' : 'completed' } },
    }),
  );
}

/** Every text surface of a report, by name. */
async function surfaces(report: ReviewReport): Promise<Record<string, string>> {
  const check = renderCheck(report, { state: 'succeeded' });
  return {
    comment: renderComment(report),
    'check title': check.title,
    'check summary': check.summary,
    'check text': check.text ?? '',
    summary: renderSummary(report),
    text: renderText(report),
    html: renderHtml(report),
    'cli report': await reportText(report),
  };
}

const dataDir = mkdtempSync(join(tmpdir(), 'yomorai-claims-'));
async function cli(args: string[]): Promise<{ code: number; stdout: string }> {
  const out: string[] = [];
  const code = await runCli([...args, '--data-dir', dataDir], {
    stdout: { write: (s) => void out.push(s) },
    stderr: { write: () => {} },
    env: { HOME: join(dataDir, 'home') },
    cwd: dataDir,
    fetch,
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
    confirm: async () => false,
  });
  return { code, stdout: out.join('') };
}

beforeAll(async () => {
  // One stored review per non-passing status, read back by the CLI from a real local data directory.
  const driver = nodeSqliteDriver(join(dataDir, 'yomorai.sqlite'));
  const store = new SqlMetadataStore(driver, { clock: { now: () => Date.UTC(2026, 10, 30, 10) } });
  await store.migrate();
  for (const status of NOT_PASSING) {
    const id = 'rev_' + status;
    const report = engineReport([sampleScenario({ id: 'sc-' + status, name: 'Scenario ' + status, status, notes: ['reason for ' + status] })]);
    await store.saveReview(sampleReview({ id, state: 'succeeded', partial: true, target: { ...report.target } }));
    await store.saveReport({ ...report, reviewId: id });
    await store.saveFindings(id, []);
  }
  await store.saveReview(sampleReview({ id: 'rev_tests', state: 'succeeded' }));
  await store.saveTestCandidates([
    sampleCandidate({ id: 'tc-failed', reviewId: 'rev_tests', name: 'cart opens', selfCheck: { status: 'failed', message: 'locator not found' } }),
    sampleCandidate({ id: 'tc-not-run', reviewId: 'rev_tests', name: 'checkout totals', selfCheck: { status: 'not_run', message: 'no browser' } }),
  ]);
  driver.close?.();
});
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

describe('no claim without execution', () => {
  it('[CLASS-007] each non-passing scenario status, alone, is named by its status on every surface and nothing says passed', async () => {
    for (const [i, status] of NOT_PASSING.entries()) {
      // Names without markdown characters, so the line can be found in the escaped output.
      const name = 'Wishlist ' + i;
      const report = engineReport([sampleScenario({ name, status, notes: ['because ' + status] })]);
      expect(report.conclusion, status).toBe('neutral');
      for (const [where, text] of Object.entries(await surfaces(report))) {
        expect(text, `${status} / ${where}`).not.toMatch(PASS);
        expect(text, `${status} / ${where}`).not.toMatch(/\bsucce(ss|ssful|eded)\b/i);
      }
      const label = scenarioStatusLabel(status);
      for (const where of ['comment', 'check text'] as const) {
        const line = (await surfaces(report))[where]!.split('\n').find((l) => l.includes(name));
        expect(line, `${status} / ${where}`).toBeDefined();
        expect(line, `${status} / ${where}`).toContain(label);
        expect(line, `${status} / ${where}`).not.toContain('Compared in both environments');
      }
      // A page the pull request doesn't touch is a deliberate skip, counted apart from scenarios that couldn't be compared.
      expect(renderComment(report), status).toContain(
        status === 'not_affected'
          ? "0 scenarios compared in both environments; 1 skipped because this pull request doesn't touch its page."
          : '0 scenarios compared in both environments; 1 not fully compared.',
      );
      expect(renderCheck(report, { state: 'succeeded' }).conclusion, status).toBe('neutral');
    }
  });

  it('[CLASS-007] every non-passing status at once beside one compared scenario: only the compared one is counted as compared', async () => {
    const scenarios = [
      sampleScenario({ id: 'sc-ok', name: 'Compared one', status: 'compared' }),
      ...NOT_PASSING.map((status, i) => sampleScenario({ id: 'sc-' + i, name: 'Not compared ' + i, status, notes: [status] })),
    ];
    const report = engineReport(scenarios);
    for (const [where, text] of Object.entries(await surfaces(report))) expect(text, where).not.toMatch(PASS);
    expect(NOT_PASSING).toContain('not_affected');
    const counts = `1 scenario compared in both environments; 1 skipped because this pull request doesn't touch its page; ${NOT_PASSING.length - 1} not fully compared.`;
    expect(renderComment(report)).toContain(counts);
    expect(renderText(report)).toContain(counts);
    expect(renderHtml(report)).toContain(counts.replace("doesn't", 'doesn&#39;t'));
    const json = JSON.parse(renderJson(report)) as ReviewReport;
    expect(json.scenarios.filter((s) => s.status === 'compared').map((s) => s.id)).toEqual(['sc-ok']);
    expect(json.conclusion).not.toBe('success');
    expect(renderJson(report)).not.toMatch(/"pass(ed)?"/i);
  });

  it('[CLASS-007] the CLI status and report output of a stored review with a non-passing scenario never say passed', async () => {
    for (const status of NOT_PASSING) {
      const plain = await cli(['status', 'rev_' + status]);
      expect(plain.code, status).toBe(0);
      expect(plain.stdout, status).not.toMatch(PASS);
      expect(plain.stdout, status).toContain('Conclusion: neutral');
      const json = await cli(['status', 'rev_' + status, '--json']);
      expect(JSON.parse(json.stdout), status).toMatchObject({ conclusion: 'neutral', partial: true });
      expect(json.stdout, status).not.toMatch(/"pass(ed)?"/i);
    }
  });

  it('[CLASS-007] test candidates whose self-check failed or never ran are never listed as passed', async () => {
    const r = await cli(['tests', 'generate', 'rev_tests']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('tc-failed');
    expect(r.stdout).toContain('(self-check failed)');
    expect(r.stdout).toContain('(self-check not_run)');
    expect(r.stdout).not.toMatch(PASS);
  });

  it('[CLASS-007] a corrupted status value is never echoed: it reads as not run, not as passed', async () => {
    for (const forged of ['passed', 'PASSED', 'success', 'ok']) {
      const report = { ...engineReport([sampleScenario({ name: 'Forged', status: 'skipped_limit' })]) };
      report.scenarios = [{ ...report.scenarios[0]!, status: forged as ScenarioStatus }];
      for (const [where, text] of Object.entries({
        comment: renderComment(report),
        text: renderText(report),
        html: renderHtml(report),
        status: statusText(sampleReview({ state: 'succeeded' }), report, []),
      })) {
        expect(text, `${forged} / ${where}`).not.toMatch(PASS);
        expect(text, `${forged} / ${where}`).not.toContain(forged === 'ok' ? 'Compared in both' : forged);
      }
      expect(
        renderComment(report)
          .split('\n')
          .find((l) => l.includes('Forged')),
      ).toContain('Not run');
    }
  });

  it('[CLASS-007] when the comment is cut to fit, skipped scenarios are still counted and nothing turns into a pass', async () => {
    const scenarios = Array.from({ length: 400 }, (_, i) =>
      sampleScenario({ id: 'sc-' + i, name: 'Route ' + i + ' ' + 'x'.repeat(100), status: NOT_PASSING[i % NOT_PASSING.length]!, notes: ['n'.repeat(300)] }),
    );
    const findings = Array.from({ length: 120 }, (_, i) =>
      sampleFinding({ id: 'F-' + String(i).padStart(3, '0'), severity: 'medium', classification: 'unintended_change', explanation: 'e'.repeat(400) }),
    );
    const report = engineReport(scenarios, findings);
    const skipped = scenarios.filter((sc) => sc.status === 'not_affected').length;
    expect(skipped).toBeGreaterThan(0);
    let counted = 0;
    for (const maxLength of [60_000, 8_000, 2_000, 600]) {
      const comment = renderComment(report, { maxLength });
      expect(comment.length).toBeLessThanOrEqual(maxLength);
      expect(comment, String(maxLength)).not.toMatch(PASS);
      expect(comment, String(maxLength)).not.toMatch(/No blocking findings/);
      // Wherever the scenario count is shown, every one is counted: the deliberate skips apart from the rest.
      if (!comment.includes('#### Pages and scenarios')) continue;
      counted++;
      expect(comment, String(maxLength)).toContain(
        `0 scenarios compared in both environments; ${skipped} skipped because this pull request doesn't touch their pages; ${400 - skipped} not fully compared.`,
      );
    }
    // The count is checked at least once, at the largest size.
    expect(counted).toBeGreaterThan(0);
  });
});
