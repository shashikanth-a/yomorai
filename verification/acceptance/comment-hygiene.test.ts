/**
 * GH-011: every comment and check Yomorai writes reads cleanly to the person it is for. One checker,
 * `commentProblems`, is run over the comment, the check run's title, summary and text, and the other check and
 * status texts, for: the live 0.0.4 trial on a real pull request, both as 0.0.4 recorded it (an older report,
 * reconstructed in `hero-note-legacy.ts`) and as the engine reviews it now (`heroNoteReview` in `hero-note-trial.ts`,
 * with undescribed changes, diagnostics with their audience and aggregate DOM counts); the landing site's
 * showcase; and synthetic reviews covering each shape a review can take.
 *
 * The checker itself is tested against the comment 0.0.4 actually posted (`fixtures/hero-note-comment-0.0.4.md`):
 * it must find every problem a reader reported there.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  renderCheck,
  renderComment,
  renderHtml,
  renderNotReviewedCheck,
  renderPendingCheck,
  renderStatusComment,
  renderUnconfiguredCheck,
  type CheckOutput,
  type CommentOptions,
} from '@yomorai/reporting';
import type { GitHubPort } from '@yomorai/core';
import type { Finding, ReviewReport, ReviewState } from '@yomorai/schemas';
import { publishConfigCheck, publishConfigResolved } from '../../apps/worker/src/checks.ts';
import { markdownToHtml } from '../../apps/landing/src/lib/markdown.ts';
import { commentProblems, HEAD_SHA, sampleFinding, sampleReport, sampleScenario, stringsOf } from '../../packages/reporting/src/testing.ts';
import { heroNoteLegacyReport, HERO_NOTE_DASHBOARD } from './hero-note-legacy.ts';
import { heroNoteReview } from './hero-note-trial.ts';

const DASHBOARD = 'https://yomorai.example.com';
const LANDING = join(import.meta.dirname, '..', '..', 'apps', 'landing', 'src', 'data');

/** Every text of a finished review that reaches a reader: the comment and the check run. */
function surfaces(report: ReviewReport, opts: CommentOptions, state: ReviewState = 'succeeded'): Record<string, string> {
  const check = renderCheck(report, { state }, opts);
  return { comment: renderComment(report, opts), 'check title': check.title, 'check summary': check.summary, 'check text': check.text ?? '' };
}

function expectClean(texts: Record<string, string>, opts: { dashboard: boolean; sources?: readonly string[] }) {
  for (const [where, text] of Object.entries(texts)) expect(commentProblems(text, opts), where).toEqual([]);
}

const checkTexts = (c: Pick<CheckOutput, 'title' | 'summary' | 'text'>) => ({ title: c.title, summary: c.summary, text: c.text ?? '' });

/* ----------------------------------------------------------------- synthetic reviews */

const visual = (id: string, over: Partial<Finding>, summary: string, location: string): Finding => {
  const base = sampleFinding({ id, category: 'visual' });
  return {
    ...base,
    route: '/',
    component: 'unknown',
    ...over,
    observation: { ...base.observation, category: 'visual', kind: summary.includes(' moved ') ? 'layout_shift' : 'added_element', route: '/', summary, location, selector: 'body/main/div[2]' },
  };
};

const SYNTHETIC: Record<string, () => { report: ReviewReport; opts: CommentOptions }> = {
  'failing regression with crops': () => ({
    report: sampleReport({
      conclusion: 'failure',
      findings: [
        visual(
          'F-001',
          { classification: 'confirmed_regression', severity: 'high', viewport: 'desktop-1440' },
          'button "Pay now" is visible in production and absent in preview',
          'Home › Form ("Checkout") › button "Pay now"',
        ),
        visual(
          'F-002',
          { classification: 'confirmed_regression', severity: 'high', viewport: 'mobile-390' },
          'button "Pay now" is visible in production and absent in preview',
          'Home › Form ("Checkout") › button "Pay now"',
        ),
        visual(
          'F-003',
          {
            classification: 'unintended_change',
            severity: 'medium',
            gate: { proposed: 'intended_change', proposedSeverity: 'medium', decided: 'unintended_change', decidedSeverity: 'medium', rules: ['intent_ref_route_mismatch'] },
          },
          '<div> moved 12.4px down',
          'Home › Footer › block containing "Terms"',
        ),
      ],
    }),
    opts: {
      dashboardUrl: DASHBOARD,
      images: { 'F-001': { production: DASHBOARD + '/api/comment-images/a/1/' + 'A'.repeat(43), preview: DASHBOARD + '/api/comment-images/b/1/' + 'B'.repeat(43) } },
    },
  }),
  'partial review': () => ({
    report: sampleReport({
      conclusion: 'neutral',
      partial: true,
      partialReasons: ['the budget was exhausted before 2 scenarios ran; 1 scenario(s) were left out by the scenario limit'],
      findings: [],
      scenarios: [
        sampleScenario(),
        sampleScenario({ id: 'sc-2', name: 'Wishlist', route: '/wishlist', status: 'skipped_limit', notes: ['left out by the scenario limit of 1'] }),
        sampleScenario({ id: 'sc-3', name: 'Load /account', route: '/account', status: 'failed', notes: ['navigation timed out after 30 s'] }),
        sampleScenario({ id: 'sc-4', name: 'Load /blog', route: '/blog', status: 'not_affected', notes: ['not planned: the pull request does not affect this route'] }),
        sampleScenario({
          id: 'sc-5',
          name: 'Load /news',
          route: '/news',
          status: 'route_not_changed',
          notes: ['not run: the pull request changes no file of this route (budgets.limits.deriveOn: changed_routes)'],
        }),
        sampleScenario({ id: 'sc-6', name: 'Delete account', route: '/account', status: 'reduced_for_safety', notes: ['steps 2 activate a destructive control and are not executed in production'] }),
      ],
    }),
    opts: { dashboardUrl: DASHBOARD },
  }),
  'nothing changed': () => ({ report: sampleReport({ conclusion: 'success', findings: [] }), opts: { dashboardUrl: DASHBOARD } }),
  'evidence gaps': () => ({
    report: sampleReport({
      conclusion: 'neutral',
      findings: [sampleFinding({ classification: 'inconclusive', severity: 'medium', evidenceCompleteness: 0.5 })],
      evidenceGaps: [
        { kind: 'screenshot', environment: 'preview', scenarioId: 'sc-1', checkpoint: 'final', reason: 'the page closed before the screenshot' },
        { kind: 'dom_snapshot', environment: 'production', scenarioId: 'sc-1', checkpoint: 'final', reason: 'the snapshot exceeded the size limit' },
      ],
    }),
    opts: { dashboardUrl: DASHBOARD },
  }),
  'performance metrics': () => ({
    report: sampleReport({
      conclusion: 'failure',
      findings: [
        sampleFinding({
          category: 'performance',
          severity: 'high',
          observation: { ...sampleFinding().observation, category: 'performance', kind: 'metric_regression', summary: 'LCP regressed on /checkout: 1200ms → 2400ms (beyond the threshold)' },
        }),
      ],
      performance: [
        {
          route: '/checkout',
          formFactor: 'mobile',
          provider: 'lighthouse',
          metrics: [
            {
              metric: 'LCP',
              production: { median: 1200, spread: 40, values: [1200] },
              preview: { median: 2400, spread: 60, values: [2400] },
              delta: 1200,
              threshold: 300,
              verdict: 'regression',
              reason: 'beyond the threshold',
            },
            {
              metric: 'CLS',
              production: { median: 0.01, spread: 0, values: [0.01] },
              preview: { median: 0.01, spread: 0, values: [0.01] },
              delta: 0,
              threshold: 0.05,
              verdict: 'within_noise',
              reason: 'within the spread',
            },
            {
              metric: 'TBT',
              production: { median: 90, spread: 5, values: [90] },
              preview: { median: null, spread: null, values: [null] },
              delta: null,
              threshold: 100,
              verdict: 'not_measured',
              reason: 'the preview run failed',
            },
          ],
        },
      ],
    }),
    opts: { dashboardUrl: DASHBOARD },
  }),
  'local review': () => ({
    report: sampleReport({
      target: { repository: 'local/shop', prNumber: 0, baseSha: 'a'.repeat(40), headSha: HEAD_SHA },
      conclusion: 'failure',
      findings: [sampleFinding(), sampleFinding({ id: 'F-002', classification: 'intended_change', severity: 'low', intentRef: 'I-1' })],
    }),
    opts: {},
  }),
};

describe('comment hygiene (GH-011)', () => {
  it('[GH-011] the checker finds every problem a reader reported in the comment 0.0.4 posted', () => {
    const posted = readFileSync(join(import.meta.dirname, 'fixtures', 'hero-note-comment-0.0.4.md'), 'utf8');
    const found = commentProblems(posted, { dashboard: true }).join('\n');
    for (const problem of [
      /character reference shown literally: .*&amp;&amp;/,
      /escaped author formatting shown literally: .*\\\*\\\*Start mapping/,
      /finding or intent id without a link: F-001/,
      /finding or intent id without a link: I-1/,
      /tag name used as a word: › element/,
      /tag name used as a word: — Div e/,
      /tag name used as a word: — P "/,
      /analysis question put to the reader/,
      /AI assessment contradicts the label without saying so/,
      /verdict says nothing else changed above an undescribed change/,
      /green verdict above an unexplained count of unintended changes/,
      /reason said twice: .*Not planned/,
    ])
      expect(found).toMatch(problem);
  });

  it('[GH-011] the checker accepts plain text and flags each kind of problem on its own', () => {
    expect(
      commentProblems('**✅ No visible change:** production and preview matched.\n\nPlain text, a [desktop F-001](https://x.example/f) link and a `hero__content` class.', { dashboard: true }),
    ).toEqual([]);
    const one = (text: string, opts = {}) => commentProblems(text, opts);
    expect(one('a &lt;b&gt; tag')[0]).toMatch(/^character reference/);
    expect(one('the \\*\\*Start\\*\\* button')).toHaveLength(1);
    expect(one('see F-001 for it')).toHaveLength(1);
    expect(one('<details>\n<summary>x</summary>\n\n`F-001`\n\n</details>', { dashboard: true })).toHaveLength(1);
    expect(one('<details>\n<summary>x</summary>\n\n`F-001`\n\n</details>')).toEqual([]);
    expect(one('rule intent_ref_unscoped applied')).toHaveLength(1);
    expect(one('- ● Home › Hero › element')).toHaveLength(1);
    expect(one('**Observed:** Div element moved')).toHaveLength(1);
    expect(one('the note “Free while in be…”', { sources: ['Free while in beta'] })).toHaveLength(1);
    expect(one('the note “Free while in beta…”', { sources: ['Free while in beta now'] })).toEqual([]);
    expect(one('### Empty\n\n### Next\n\ntext')).toHaveLength(1);
    expect(one('- **Skipped (left out by the scenario limit)**: a — left out by the scenario limit of 1')).toHaveLength(1);
    expect(one('**✅ Looks as intended:** fine.\n\nCounts: 2 unintended changes')).toHaveLength(1);
    expect(one('**▲ Unintended change · Low** · visual — x\n\n**Observed:** y.\n- **AI assessment:** This matches the intended change.')).toHaveLength(1);
    expect(
      one(
        "**▲ Unintended change · Low** · visual — x\n\n- **AI assessment:** This matches the intended change.\n- The AI thinks this matches the pull request's intent, but Yomorai couldn't confirm it.",
      ),
    ).toEqual([]);
  });

  it('[GH-011] the live trial reads cleanly: comment and check, with and without a dashboard', () => {
    const report = heroNoteLegacyReport();
    const sources = stringsOf(report);
    expectClean(surfaces(report, { dashboardUrl: HERO_NOTE_DASHBOARD }), { dashboard: true, sources });
    expectClean(surfaces(report, {}), { dashboard: false, sources });
  });

  it('[GH-011] the live trial says each thing once and in words: routes not checked, the verdict, informational differences', () => {
    const body = renderComment(heroNoteLegacyReport(), { dashboardUrl: HERO_NOTE_DASHBOARD });
    const notChecked = body.split('\n').filter((l) => l.includes('/privacy'));
    expect(notChecked).toEqual(["- **Not checked, because this pull request doesn't touch them and they aren't marked critical**: `/privacy`, `/terms`, `/support`"]);
    const verdict = body.split('\n').find((l) => l.startsWith('**✅'))!;
    expect(verdict).not.toContain('›');
    expect(verdict).toContain("also makes 1 change its description doesn't mention");
    expect(verdict).toContain('1 informational difference');
    expect(body).toContain('- ℹ Informational · DOM · Home (on desktop and mobile)');
    expect(body).toContain('0 unintended changes');
    expect(body).toContain("Described in the PR: “Adds a short note under the hero's Start mapping and How it works buttons.”");
    expect(body).toContain('The content block \\(hero\\_\\_content\\) moved up about 38 px');
    expect(body).toContain('The text “Free while in beta · No credit card” appears in preview and not in production');
    expect(body).toContain('tsc \\-b \\&\\& vite build');
    // An older report records no audience: every question is treated as the author's.
    expect(body).toContain("What Yomorai couldn't determine from the pull request, for its author to answer:\n\n- Which routes render the changed modules?");
    expect(body).toContain(`- Text “Free while in beta · No…”: [desktop F-002](${HERO_NOTE_DASHBOARD}/acme/atlas/reviews/rev_1m8w99201y6zpw06ad2/findings/F-002) · [mobile F-005](`);
  });

  describe('the live trial as the engine reviews it now', () => {
    const FIXTURE = join(import.meta.dirname, 'fixtures', 'hero-note-engine-comment.md');
    let report: ReviewReport;
    let body: string;
    beforeAll(async () => {
      const { outcome } = await heroNoteReview();
      report = outcome.report!;
      body = renderComment(report, { dashboardUrl: HERO_NOTE_DASHBOARD });
    });

    it('[GH-011, INTENT-010, INTENT-011, CLASS-021] reads cleanly: comment and check, with and without a dashboard', () => {
      const sources = stringsOf(report);
      expectClean(surfaces(report, { dashboardUrl: HERO_NOTE_DASHBOARD }), { dashboard: true, sources });
      expectClean(surfaces(report, {}), { dashboard: false, sources });
    });

    it('[GH-011] matches the reviewed rendering (UPDATE_FIXTURES=1 rewrites it)', () => {
      if (process.env.UPDATE_FIXTURES === '1') writeFileSync(FIXTURE, body + '\n');
      expect(body + '\n').toBe(readFileSync(FIXTURE, 'utf8'));
    });

    it('[GH-011, INTENT-010] lists the build tooling as the one undescribed change, paths in code, and the verdict counts it', () => {
      const also = body.split('### Also in this PR, not in the description\n\n')[1]!.split('\n\n')[0]!;
      expect(also).toBe('- Build tooling: the build script in `package.json` changes and `tools/build-id.mjs` is added.');
      const verdict = body.split('\n').find((l) => l.startsWith('**✅'))!;
      expect(verdict).toBe(
        "**✅ Looks as intended:** the 2 changes the pull request describes appear as described, and nothing else changed on the 2 page views compared. The pull request also makes 1 change its description doesn't mention; it is listed under “Also in this PR”.",
      );
      // The described stylesheet is never presented as undescribed, nor as something the author stated.
      expect(also).not.toContain('index.css');
      expect(body).toContain('- From the diff: The appearance of HeroZoom may change wherever it is rendered, because the stylesheet src/index.css changed.');
      expect(body).not.toMatch(/Intended change: .*build/i);
    });

    it("[CLASS-021, GH-011, RUNTIME-003] the DOM count is part of the note: no line of its own, its findings beside the note's", () => {
      const intended = body.split('### ● As intended\n\n')[1]!.split('\n\n')[0]!;
      expect(intended.split('\n').filter((l) => l.startsWith('- ●'))).toHaveLength(2);
      expect(intended).not.toContain('container element');
      const counts = report.findings.filter((f) => f.observation.kind === 'structure_change');
      expect(counts.map((f) => f.intentLink?.method)).toEqual(['aggregate', 'aggregate']);
      const refs = body.split('\n').find((l) => l.startsWith('- Text “Free while in beta'))!;
      for (const f of counts) expect(refs).toContain(`[${f.viewport.split('-')[0]} ${f.id}](${HERO_NOTE_DASHBOARD}/acme/atlas/reviews/${report.reviewId}/findings/${f.id})`);
      expect(refs).toContain('; DOM count: ');
      for (const f of report.findings) expect(body).toContain(f.id);
    });

    it('[GH-011, INTENT-011] shows the author only what the author can answer, once; the full report keeps the rest', () => {
      const internal = report.intent!.uncertainty.diagnostics!.filter((d) => d.audience === 'internal');
      expect(internal.length).toBeGreaterThan(0);
      for (const d of internal) expect(body).not.toContain(d.text.slice(0, 30));
      // Every reason and question kept for the dashboard is counted, in neutral words (2 reasons, 2 questions).
      expect(body).toContain('- 4 notes about how this review was analysed are in the dashboard.');
      const questions = body.split("What Yomorai couldn't determine from the pull request, for its author to answer:\n\n")[1]!.split('\n\n')[0]!;
      expect(questions).toBe('- Are the change to the build script in `package.json` and the new file `tools/build-id.mjs` meant to be part of this pull request?');
      expect(body).not.toContain('leftover tooling');
      const html = renderHtml(report);
      for (const d of internal.filter((x) => x.kind === 'reason')) expect(html).toContain(d.text.slice(0, 30));
    });
  });

  it('[GH-011] the landing showcase reads cleanly', () => {
    const sources = stringsOf(JSON.parse(readFileSync(join(LANDING, 'review.json'), 'utf8')));
    const check = JSON.parse(readFileSync(join(LANDING, 'check.json'), 'utf8')) as CheckOutput;
    expectClean({ comment: readFileSync(join(LANDING, 'comment.md'), 'utf8'), ...checkTexts(check) }, { dashboard: false, sources });
  });

  for (const [name, build] of Object.entries(SYNTHETIC)) {
    it(`[GH-011] a review reads cleanly: ${name}`, () => {
      const { report, opts } = build();
      const dashboard = Boolean(opts.dashboardUrl);
      const sources = stringsOf(report);
      expectClean(surfaces(report, opts), { dashboard, sources });
      if (report.conclusion !== 'failure') expectClean(surfaces(report, opts, 'budget_exhausted'), { dashboard, sources });
    });
  }

  it('[GH-011] waiting, running, failed, superseded and other check texts read cleanly', () => {
    const states: ReviewState[] = ['pending_approval', 'queued', 'running', 'awaiting_human_auth', 'cancelled', 'superseded', 'failed', 'budget_exhausted', 'succeeded'];
    for (const state of states)
      for (const dashboardUrl of [DASHBOARD, null]) {
        const check = renderPendingCheck({
          state,
          headSha: HEAD_SHA,
          reviewId: 'rev_1',
          dashboardUrl,
          repository: 'acme/shop',
          prNumber: 7,
          reason: state === 'cancelled' ? 'a newer commit was pushed' : null,
          failure: state === 'failed' ? { code: 'browser_crashed', stage: 'capture', message: 'Chromium exited & left no trace <oops>' } : null,
          humanAuth: state === 'awaiting_human_auth' ? { url: DASHBOARD + '/auth/1', expiresAt: '2026-12-02T21:00:00.000Z' } : null,
        });
        expectClean(checkTexts(check), { dashboard: Boolean(dashboardUrl) });
      }
    for (const state of ['pending_approval', 'queued', 'running'] as ReviewState[])
      expectClean({ status: renderStatusComment({ state, headSha: HEAD_SHA, reviewId: 'rev_1', dashboardUrl: DASHBOARD, approver: 'maintainer', channel: 'comment' }) }, { dashboard: true });
  });

  it('[GH-011] not-reviewed, fork and unconfigured checks read cleanly', () => {
    for (const reason of ['draft', 'labels', 'paths', 'paths_unknown', 'base_branch', 'event_not_enabled', 'config_fixed', null])
      expectClean(checkTexts(renderNotReviewedCheck({ headSha: HEAD_SHA, reason, prNumber: 12, dashboardUrl: DASHBOARD })), { dashboard: true });
    // A fork's pull request: a press by someone who may not start a review is explained on the check.
    expectClean(
      checkTexts(
        renderNotReviewedCheck({
          headSha: HEAD_SHA,
          reason: 'draft',
          prNumber: 12,
          refusal: { actor: 'contributor', message: 'only a maintainer can start a review of a pull request from a fork & it was not one' },
        }),
      ),
      { dashboard: false },
    );
    expectClean(checkTexts(renderNotReviewedCheck({ headSha: HEAD_SHA, reviewedIn: 'rev_2', dashboardUrl: DASHBOARD, repository: 'acme/shop' })), { dashboard: true });
    const unconfigured = renderUnconfiguredCheck({ repository: 'acme/shop', homepage: 'https://shop.example.com', deployments: [], dashboardUrl: DASHBOARD });
    expectClean(checkTexts(unconfigured), { dashboard: true });
  });

  it('[GH-011] the configuration checks read cleanly: a path reads as written and a message shows no entity', async () => {
    const written: { title: string; summary: string }[] = [];
    const github = { upsertCheckRun: async (input: { title: string; summary: string }) => (written.push(input), 1) } as unknown as GitHubPort;
    await publishConfigCheck(github, { repository: 'acme/shop', headSha: HEAD_SHA, issues: [{ path: 'environments.preview_url', message: 'Expected an https URL & got <none> for `preview`' }] });
    await publishConfigResolved(github, { repository: 'acme/shop', headSha: HEAD_SHA, externalId: 'yomorai:config' });
    for (const c of written) expectClean({ title: c.title, summary: c.summary }, { dashboard: false });
    // A code span shows its text literally, so the path is not escaped inside it.
    expect(written[0]!.summary).toContain('`environments.preview_url`');
  });

  it('[GH-011] the landing page renders a backslash-escaped ampersand and angle bracket as the characters', () => {
    expect(markdownToHtml('tsc \\-b \\&\\& vite build \\<b\\>')).toContain('tsc -b &amp;&amp; vite build &lt;b&gt;');
  });
});
