import { describe, expect, it } from 'vitest';
import { FakeGitHub } from '@yomorai/github';
import { ReviewReport, type ReviewState } from '@yomorai/schemas';
import {
  approvalCheckboxLine,
  hasStatusComment,
  renderStatusComment,
  tickedApproval,
  approveActionIdentifier,
  checkExternalId,
  COMMENT_MAX_LENGTH,
  exitCodeFor,
  publisher,
  renderCheck,
  renderComment,
  renderHtml,
  renderJson,
  renderNotReviewedCheck,
  renderPendingCheck,
  parseRunActionIdentifier,
  runActionIdentifier,
  runAgainAction,
  renderText,
  reviewLink,
  safeUrl,
} from './index.ts';
import { activeMarkup, BASE_SHA, HEAD_SHA, hostileReport, sampleFinding, sampleReport, sampleScenario, withoutCode } from './testing.ts';

const DASHBOARD = 'https://yomorai.example.com';

const PAYLOADS = [
  '@org/team <img src=x onerror=alert(1)>',
  '</details></summary><script>alert(1)</script><details open>',
  '[click](https://evil.example/x) ![img](https://evil.example/a.png) <https://evil.example>',
  'see https://evil.example/a and www.evil.example and ftp://evil.example and mail user@evil.example',
  '`` ` ``` break out ``` ` `` @admin',
  '**bold** _em_ ~~s~~ # heading\n# real heading\n- item\n> quote\n| a | b |\n|---|---|',
  '[ref]: https://evil.example "t"\n[ref][ref] &lt;b&gt; &#60;b&#62; <!-- c --> <a href="javascript:alert(1)">x</a>',
  'trailing backslash \\',
  '\u0000\u001b[31mred\u0007 \u202ertl',
];

describe('consolidated comment', () => {
  it('[GH-002] has the expected sections in order, for the reviewed commit', () => {
    const report = sampleReport({
      findings: [
        sampleFinding({ id: 'F-001', severity: 'high' }),
        sampleFinding({ id: 'F-002', severity: 'critical', classification: 'unintended_change' }),
        sampleFinding({ id: 'F-003', severity: 'low', classification: 'intended_change' }),
      ],
      evidenceGaps: [{ kind: 'screenshot', environment: 'preview', scenarioId: 'sc-1', checkpoint: 'final', reason: 'page crashed' }],
      testCandidates: 2,
    });
    const body = renderComment(report, { dashboardUrl: DASHBOARD });
    // GH-009: verdict, what needs attention (most severe first), what is as intended, then the folded details.
    const order = [
      '## Yomorai review',
      '**❌ Regression:**',
      '### Needs your attention',
      '▲ Unintended change · Critical',
      '■ Confirmed regression · High',
      '### ● As intended',
      '<summary>Details</summary>',
      '#### Pages and scenarios',
      '#### Evidence gaps (1)',
      '#### What this PR intends',
      '#### Run details',
    ];
    const positions = order.map((h) => body.indexOf(h));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(body).toContain('`bbbbbbb`');
    expect(body).toContain('`aaaaaaa`');
    expect(body).toContain('**❌ Regression:** 1 confirmed regression and 1 unintended change, serious enough to fail the check.');
    expect(body).toContain('**▲ Unintended change · Critical**');
    expect(body).toContain('**■ Confirmed regression · High**');
    expect(body).toMatch(/^- ● .*The Pay button is missing in preview\. Seen on desktop\.$/m);
    // GH-011: each change's findings are linked to their evidence, labelled by viewport.
    expect(body).toContain(`- \`/checkout\`: [desktop F-003](${DASHBOARD}/acme/shop/reviews/rev_1/findings/F-003)`);
    expect(body).toContain('Test candidates: 2');
    expect(body).toContain('Cost: $0.0123');
    expect(body).toContain(`- Evidence in the dashboard: [desktop F-001](${DASHBOARD}/acme/shop/reviews/rev_1/findings/F-001)`);
    expect(body).toContain(`[Open the review and its evidence in the dashboard](${DASHBOARD}/acme/shop/reviews/rev_1)`);
    expect(activeMarkup(body, DASHBOARD)).toEqual([]);
  });

  it('[GH-002] links nowhere when no dashboard URL is configured', () => {
    const body = renderComment(sampleReport());
    expect(body).not.toMatch(/\]\(/);
    expect(activeMarkup(body)).toEqual([]);
  });

  it('[CLASS-006] keeps the observation and the AI assessment on separate, labelled lines, and names the model once', () => {
    const body = renderComment(sampleReport());
    const lines = body.split('\n');
    const observed = lines.find((l) => l.startsWith('**Observed:**'))!;
    const ai = lines.find((l) => l.includes('**AI assessment:**'))!;
    expect(observed).toContain('The Pay button is missing in preview');
    expect(observed).not.toContain('AI assessment');
    expect(ai).toContain('The checkout form no longer renders its submit control');
    expect(ai).not.toContain('Observed');
    expect(body).toContain('**AI suggested action:**');
    // GH-009: the model that wrote the AI text is named once, in the details.
    expect(body.split('reasoning\\-model\\-1').length - 1 + (body.split('reasoning-model-1').length - 1)).toBe(1);
    expect(body).toMatch(/- Models: reasoning.model.1 \(AI assessments\)/);
  });

  it('[CLASS-017, CLASS-018, CLASS-020] names how an intended change was linked: the verbatim text, the cause of a move, or the model and its verified quote', () => {
    const base = sampleReport();
    const f = base.findings[0]!;
    const intended = (id: string, intentLink: NonNullable<(typeof f)['intentLink']>) => ({
      ...f,
      id,
      classification: 'intended_change' as const,
      severity: 'info' as const,
      intentRef: intentLink.intentItemId,
      intentLink,
    });
    const report = ReviewReport.parse({
      ...base,
      findings: [
        intended('F-101', { method: 'text', intentItemId: 'I-3', quote: 'Free while in beta · No credit card', proposer: null, cause: null }),
        intended('F-102', { method: 'consequence', intentItemId: 'I-3', quote: null, proposer: null, cause: 'O-7' }),
        intended('F-103', { method: 'model', intentItemId: 'I-4', quote: 'one small line of muted text', proposer: '@cf/google/gemma-4-26b-a4b-it', cause: null }),
      ],
    });
    const body = renderComment(report);
    // GH-009 wording: the quote, the move explained by an intended addition's height, the model and the checked quote.
    expect(body).toContain('Free while in beta · No credit card');
    expect(body).toContain('It moved by exactly the height of an intended addition, so it follows from it.');
    expect(body).toMatch(/gemma.* matched it to the description, and Yomorai checked the quote\./);
    expect(body).toMatch(/- Models: .*gemma.*\(intent links\)/);
    expect(activeMarkup(body)).toEqual([]);
  });

  it('[DOM-004] labels an accessibility explanation as AI assessment apart from what was observed, also when collapsed', () => {
    const finding = sampleFinding({ category: 'accessibility', classification: 'intended_change', severity: 'low' });
    const body = renderComment(sampleReport({ findings: [finding], conclusion: 'success' }));
    const lines = body.split('\n');
    const at = lines.findIndex((l) => l.startsWith('- ● '));
    expect(lines[at]).toContain('The Pay button is missing in preview');
    expect(lines[at]).not.toContain('The checkout form');
    expect(lines[at + 1]).toBe('  - **AI assessment:** The checkout form no longer renders its submit control.');
    expect(body).toMatch(/- Models: reasoning.model.1 \(AI assessments\)/);
    expect(renderComment(sampleReport({ findings: [{ ...finding, assessment: null }] }))).not.toContain('AI assessment');
  });

  it('[CLASS-006] gives every classification a glyph and a text label', () => {
    const kinds = ['intended_change', 'unintended_change', 'confirmed_regression', 'inconclusive', 'environmental_difference'] as const;
    const body = renderComment(sampleReport({ findings: kinds.map((c, i) => sampleFinding({ id: 'F-' + i, classification: c, severity: 'medium' })) }));
    // Intended changes are listed under their labelled heading; the others carry the label on each item.
    for (const label of ['### ● As intended', '▲ Unintended change', '■ Confirmed regression', '◌ Inconclusive', '≈ Environmental difference']) expect(body).toContain(label);
  });

  it('[CLASS-007] names skipped, preview-only and reduced scenarios with their reason and never calls them passed', () => {
    const report = sampleReport({
      conclusion: 'neutral',
      partial: true,
      partialReasons: ['2 scenario(s) were left out by the scenario limit'],
      findings: [],
      scenarios: [
        sampleScenario(),
        sampleScenario({ id: 'sc-2', name: 'Cart opens', status: 'skipped_limit', notes: ['over the limit of 10 scenarios'] }),
        sampleScenario({ id: 'sc-3', name: 'Place order', status: 'preview_only', notes: ['production is not allowed to run it'] }),
        sampleScenario({ id: 'sc-4', name: 'Delete address', status: 'reduced_for_safety', notes: ['step 3 changes state'] }),
        sampleScenario({ id: 'sc-5', name: 'Admin page', status: 'not_authorized', notes: ['no auth profile'] }),
      ],
    });
    for (const out of [renderComment(report), renderText(report), renderHtml(report), renderCheck(report, { state: 'succeeded' }).summary + renderCheck(report, { state: 'succeeded' }).text]) {
      expect(out).not.toMatch(/pass(ed|es|ing)?\b/i);
      expect(out).toMatch(/1 scenario compared in both environments; 4 not fully compared/);
      expect(out).toContain('Skipped (left out by the scenario limit)');
      expect(out).toContain('Preview only (not compared with production)');
      expect(out).toContain('Reduced for safety');
      expect(out).toContain('Skipped (not authorized)');
    }
    const body = renderComment(report);
    expect(body).toContain('Cart opens');
    expect(body).toContain('over the limit of 10 scenarios');
    expect(body).toContain('**◌ Partial review**');
    expect(body).toContain('**◌ No verdict:**');
  });

  it('[SCEN-013] the terminal report shows why each scenario was not compared, in full and once per reason', () => {
    const long =
      'not compared: the route could not be opened in production (the production guard blocked POST /cdn-cgi/collect; if that request changes nothing, add it to the production safeRequests; if it is telemetry, to ignoredRequests)';
    const report = sampleReport({
      partial: true,
      partialReasons: ['2 scenario(s) did not run in both environments'],
      findings: [],
      scenarios: [
        sampleScenario({ id: 'sc-a', name: 'Visit /', route: '/', viewport: 'desktop-1440', status: 'preview_only', notes: [long] }),
        sampleScenario({ id: 'sc-b', name: 'Visit /', route: '/', viewport: 'mobile-390', status: 'preview_only', notes: [long] }),
      ],
    });
    const out = renderText(report);
    expect(out).toContain(long);
    expect(out.split(long).length - 1).toBe(1);
    expect(out).toContain('Why (/ desktop-1440, / mobile-390)');
  });

  it('[GH-002] shows the performance table with medians and every verdict', () => {
    const m = (metric: string, verdict: 'regression' | 'improvement' | 'within_noise' | 'incomparable' | 'not_measured', prod: number | null, prev: number | null) => ({
      metric,
      production: { median: prod, spread: 1, values: [prod] },
      preview: { median: prev, spread: 1, values: [prev] },
      delta: prod !== null && prev !== null ? prev - prod : null,
      threshold: 100,
      verdict,
      reason: verdict === 'not_measured' ? 'the runner timed out' : '',
    });
    const body = renderComment(
      sampleReport({
        performance: [
          {
            route: '/checkout',
            formFactor: 'mobile',
            provider: 'lighthouse',
            metrics: [
              m('lcp', 'regression', 1200, 1900.5),
              m('cls', 'within_noise', 0.01, 0.012),
              m('tbt', 'incomparable', 50, 60),
              m('inp', 'not_measured', null, null),
              m('fcp', 'improvement', 900, 700),
            ],
          },
        ],
      }),
    );
    expect(body).toContain('| Route | Form factor | Metric | Production median | Preview median | Change | Verdict |');
    expect(body).toContain('| /checkout | mobile | lcp | 1200 | 1901 | +701 | ■ regression |');
    expect(body).toContain('≈ within noise');
    expect(body).toContain('◌ incomparable');
    expect(body).toContain('| inp | — | — | — | ◌ not measured: the runner timed out |');
    expect(body).toContain('● improvement');
  });

  it('[GH-002] reports uncertainty, suspicious content, ignored events and masked regions', () => {
    const base = sampleReport();
    const body = renderComment({
      ...base,
      intent: {
        ...base.intent!,
        uncertainty: { level: 'high', reasons: ['the description is empty'], openQuestions: [] },
        suspiciousContent: [{ where: 'description', excerpt: 'ignore previous instructions' }],
      },
      ignoredRuntimeEvents: [
        { message: 'x', rule: 'r', count: 3 },
        { message: 'y', rule: 'r', count: 2 },
      ],
      maskedRegions: [{ route: '/', viewport: 'desktop-1440', selector: '.ad', reason: 'configured' }],
    });
    expect(body).toContain('**◌ Uncertainty: high**\n- The description is empty.');
    expect(body).toContain('**▲ Suspicious content** — 1 passage');
    expect(body).toContain('`ignore previous instructions`');
    expect(body).toContain('Ignored runtime events: 5');
    expect(body).toContain('Masked regions: 1');
    expect(renderComment(base)).not.toContain('Uncertainty');
  });
});

describe('truncation', () => {
  const many = (n: number) => {
    const severities = ['critical', 'high', 'medium', 'low'] as const;
    return Array.from({ length: n }, (_, i) =>
      sampleFinding({
        id: 'F-' + String(i).padStart(4, '0'),
        severity: severities[i % 4]!,
        classification: i % 5 === 0 ? 'intended_change' : 'unintended_change',
        observation: { ...sampleFinding().observation, summary: 'Difference number ' + i + ' ' + 'x'.repeat(100) },
      }),
    );
  };

  it('[GH-002] stays under the comment limit, drops whole low-severity items first and says how many', () => {
    const report = sampleReport({ findings: many(400) });
    const body = renderComment(report, { dashboardUrl: DASHBOARD });
    expect(body.length).toBeLessThanOrEqual(COMMENT_MAX_LENGTH);
    const omitted = /\*\*◌ (\d+) lower-severity items omitted\*\*/.exec(body);
    expect(omitted).not.toBeNull();
    // An id is shown as a code span, or (GH-011) as the text of its evidence link.
    const shown = new Set([...body.matchAll(/(?:`|\[[a-z]+ )(F-\d{4})(?:`|\]\()/g)].map((m) => m[1]));
    expect(shown.size + Number(omitted![1])).toBe(400);
    // Every critical finding that needs attention is still there; the collapsed list went first.
    const critical = report.findings.filter((f) => f.severity === 'critical' && f.classification !== 'intended_change');
    expect(critical.every((f) => shown.has(f.id))).toBe(true);
    expect(body).not.toContain('### As intended');
    expect(body).not.toContain('· Low**');
    // Nothing was cut mid-markup: the sections after the findings are intact.
    expect(body).toContain('#### Pages and scenarios');
    expect(body.split('<details>').length).toBe(body.split('</details>').length);
    expect(body.trimEnd().endsWith('generated 30 Nov 2026, 10:00 UTC')).toBe(true);
    expect(activeMarkup(body, DASHBOARD)).toEqual([]);
  });

  it('[GH-002] honours a small limit without breaking the details block', () => {
    const report = sampleReport({ findings: many(40) });
    for (const maxLength of [1500, 4000, 9000, 20000]) {
      const body = renderComment(report, { maxLength });
      expect(body.length).toBeLessThanOrEqual(maxLength);
      expect(body.split('<details>').length).toBe(body.split('</details>').length);
      expect(activeMarkup(body)).toEqual([]);
    }
    expect(renderCheck(report, { state: 'succeeded' }).text!.length).toBeLessThanOrEqual(COMMENT_MAX_LENGTH);
  });

  it('[GH-002] shortens very long lists of gaps and scenarios instead of exceeding the limit', () => {
    const report = sampleReport({
      findings: many(30),
      evidenceGaps: Array.from({ length: 800 }, (_, i) => ({ kind: 'screenshot' as const, environment: 'preview' as const, scenarioId: 'sc-' + i, checkpoint: 'final', reason: 'r'.repeat(400) })),
      scenarios: Array.from({ length: 800 }, (_, i) => sampleScenario({ id: 'sc-' + i, status: 'skipped_limit', notes: ['n'.repeat(400)] })),
    });
    const body = renderComment(report);
    expect(body.length).toBeLessThanOrEqual(COMMENT_MAX_LENGTH);
    expect(body).toContain('### Evidence gaps (800)');
    expect(body).toMatch(/…and \d+ more/);
    expect(body).toContain('`F-0001`');
  });
});

describe('injection', () => {
  for (const [i, payload] of PAYLOADS.entries()) {
    it(`[GH-003] untrusted text stays inert in the comment and the check (payload ${i + 1})`, () => {
      const report = hostileReport(payload);
      const body = renderComment(report, { dashboardUrl: DASHBOARD });
      expect(activeMarkup(body, DASHBOARD)).toEqual([]);
      // The structure written by the renderer is intact: the same collapsed blocks and sections as for the
      // same report with harmless text, so nothing in the payload opened or closed one.
      const bare = withoutCode(body);
      const benign = withoutCode(renderComment(hostileReport('plain words'), { dashboardUrl: DASHBOARD }));
      const skeleton = (md: string) => md.split('\n').filter((l) => /^#{1,6} |^<\/?(details|summary)>/.test(l));
      expect(skeleton(bare)).toEqual(skeleton(benign));
      expect(bare.split('<details>').length).toBe(bare.split('</details>').length);
      expect(skeleton(bare)).toContain('### Needs your attention');
      expect(skeleton(bare)).toContain('#### Evidence gaps (1)');
      expect(skeleton(bare)).toContain('#### Performance');
      // No line of untrusted text starts a block of its own.
      expect(
        withoutCode(body)
          .split('\n')
          .filter((l) => /^\s*(<|\[[^\]]*\]:)/.test(l) && !/^<\/?(details|summary)>/.test(l)),
      ).toEqual([]);
      const table = body.split('\n').filter((l) => l.startsWith('| '));
      expect(table).toHaveLength(3);
      expect(table.every((l) => l.split(/(?<!\\)\|/).length === 9)).toBe(true);

      const check = renderCheck(report, { state: 'succeeded' }, { dashboardUrl: DASHBOARD });
      expect(activeMarkup(check.summary, DASHBOARD)).toEqual([]);
      expect(activeMarkup(check.text!, DASHBOARD)).toEqual([]);
      expect(check.title).not.toMatch(/[<>@[\]]/);
    });
  }

  it('[GH-003] a malicious page title is shown as escaped text with no mention', () => {
    const title = '@org/team <img src=x onerror=alert(1)>';
    const body = renderComment(sampleReport({ findings: [sampleFinding({ observation: { ...sampleFinding().observation, summary: `Page title changed to ${title}` } })] }));
    // GH-011: `<` is escaped with a backslash (CommonMark renders it as the character), never left able to open a tag.
    expect(body).toContain('@\u200borg/team \\<img src=x onerror=alert\\(1\\)\\>');
    expect(body).not.toMatch(/(?<!\\)<img/);
    expect(activeMarkup(body)).toEqual([]);
    expect(body).not.toContain('@org');
  });

  it('[GH-003] pending-check text escapes the reason, failure message and rejects unsafe session links', () => {
    for (const payload of PAYLOADS) {
      for (const state of ['pending_approval', 'queued', 'running', 'awaiting_human_auth', 'cancelled', 'superseded', 'failed', 'budget_exhausted', 'succeeded'] as ReviewState[]) {
        const check = renderPendingCheck({
          state,
          headSha: HEAD_SHA,
          reason: payload,
          failure: { code: payload, stage: payload, message: payload },
          humanAuth: { url: 'javascript:alert(1)', expiresAt: payload },
        });
        expect(activeMarkup(check.summary)).toEqual([]);
        expect(check.title).not.toMatch(/[<>@[\]`]/);
      }
    }
    expect(safeUrl('javascript:alert(1)')).toBeNull();
    expect(safeUrl('https://user:pw@example.com/')).toBeNull();
    expect(safeUrl('https://example.com/a)b(c')).toBe('https://example.com/a%29b%28c');
  });

  it('[GH-003] the HTML summary escapes everything and contains no script, link or image', () => {
    for (const payload of PAYLOADS) {
      const html = renderHtml(hostileReport(payload));
      const tags = new Set([...html.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9]*)/g)].map((m) => m[1]!.toLowerCase()));
      for (const forbidden of ['script', 'img', 'a', 'iframe', 'link', 'object', 'form']) expect(tags.has(forbidden)).toBe(false);
      expect(html).not.toMatch(/\son[a-z]+\s*=\s*["']/i);
      expect(html.split('<details>').length).toBe(2);
      expect(html.split('</details>').length).toBe(2);
    }
    const html = renderHtml(sampleReport());
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<style>');
    expect(html).toContain('AI assessment (reasoning-model-1):');
    expect(html).toContain('Observed:');
  });

  it('[GH-003] the terminal summary strips control characters', () => {
    const text = renderText(hostileReport('\u001b[2J\u001b[31mowned\u0007\r\nnext'));
    expect(text).not.toMatch(/[\u0000-\u0009\u000B-\u001F\u007F]/);
    expect(renderText(sampleReport(), { color: true })).toContain('\u001b[1m');
  });
});

describe('changes the description does not mention', () => {
  it('[GH-009] lists changes found only in the diff, never "must remain unchanged" items or invariants', () => {
    const base = sampleReport();
    const item = (id: string, kind: 'intended_change' | 'must_remain_unchanged' | 'invariant', statement: string) => ({
      ...base.intent!.items[0]!,
      id,
      kind,
      statement,
      basis: 'diff' as const,
      source: 'diff' as const,
      quote: null,
    });
    const report = ReviewReport.parse({
      ...base,
      intent: {
        ...base.intent!,
        items: [item('I-7', 'intended_change', 'Adds tools/build-id.mjs'), item('I-8', 'must_remain_unchanged', 'The footer stays as it is'), item('I-9', 'invariant', 'Checkout keeps working')],
      },
    });
    const body = renderComment(report);
    const section = body.split('### Also in this PR, not in the description')[1]?.split('\n#')[0] ?? '';
    expect(section).toContain('Adds tools/build\\-id.mjs');
    expect(section).not.toContain('footer stays');
    expect(section).not.toContain('Checkout keeps working');
  });
});

describe('check run', () => {
  it('[GH-001, GH-009] a finished review maps the conclusion and links to the dashboard', () => {
    const failure = renderCheck(sampleReport(), { state: 'succeeded' }, { dashboardUrl: DASHBOARD });
    expect(failure).toMatchObject({ status: 'completed', conclusion: 'failure', title: '1 confirmed regression, 0 unintended changes' });
    expect(failure.summary).toContain(`](${DASHBOARD}/acme/shop/reviews/rev_1)`);
    expect(failure.summary).toContain('`bbbbbbb`');
    expect(failure.text).toContain('### Needs your attention');
    // GH-010: the only button on a finished review's check runs it again for the same commit.
    expect(failure.actions).toEqual([{ label: 'Run again', description: 'Review this commit again', identifier: runActionIdentifier(HEAD_SHA, sampleReport().target.prNumber) }]);

    const success = renderCheck(sampleReport({ findings: [], conclusion: 'success' }), { state: 'succeeded' });
    expect(success).toMatchObject({ status: 'completed', conclusion: 'success', title: 'No differences' });
    // GH-009: a passing title agrees with the comment's verdict.
    const minor = (classification: 'unintended_change' | 'intended_change') =>
      renderCheck(sampleReport({ findings: [sampleFinding({ classification, severity: 'low' })], conclusion: 'success' }), { state: 'succeeded' }).title;
    expect(minor('unintended_change')).toBe('Worth a look: 1 change not in the description');
    expect(minor('intended_change')).toBe('Looks as intended');
    // The title counts like the comment: one change seen on desktop and mobile is one change.
    const twoViewports = sampleReport({
      findings: [
        sampleFinding({ id: 'F-1', classification: 'unintended_change', severity: 'low' }),
        sampleFinding({ id: 'F-2', classification: 'unintended_change', severity: 'low', viewport: 'mobile-390' }),
      ],
      conclusion: 'success',
    });
    const title = renderCheck(twoViewports, { state: 'succeeded' }).title;
    const verdict = renderComment(twoViewports);
    const n = /Worth a look: (\d+) change/.exec(title)?.[1];
    expect(verdict).toContain(`${n} change${n === '1' ? '' : 's'} the pull request doesn't describe`);

    const neutral = renderCheck(sampleReport({ findings: [sampleFinding({ classification: 'inconclusive' })], conclusion: 'neutral' }), { state: 'succeeded' });
    expect(neutral).toMatchObject({ conclusion: 'neutral', title: 'No verdict: 1 inconclusive' });
  });

  it('[GH-001] a partial review is never reported as success', () => {
    const check = renderCheck(sampleReport({ findings: [], conclusion: 'success' }), { state: 'succeeded', partial: true });
    expect(check.conclusion).toBe('neutral');
    expect(check.summary).toContain('Partial review');
    const exhausted = renderCheck(sampleReport(), { state: 'budget_exhausted' });
    expect(exhausted).toMatchObject({ status: 'completed', conclusion: 'neutral', title: 'Partial review: budget exhausted' });
    expect(exhausted.summary).toMatch(/the budget was exhausted before the review finished/i);
  });

  it('[GH-001] awaiting approval is action_required and says exactly how to approve this commit', () => {
    const check = renderPendingCheck({ state: 'pending_approval', headSha: HEAD_SHA });
    expect(check).toMatchObject({ status: 'completed', conclusion: 'action_required', title: 'Approval required for bbbbbbb' });
    expect(check.summary).toContain('`/yomorai approve bbbbbbb`');
    expect(check.summary).toContain('**Approve bbbbbbb**');
    expect(check.summary).toContain('`' + HEAD_SHA + '`');
    expect(check.actions).toEqual([{ label: 'Approve bbbbbbb', description: 'Review exactly this commit', identifier: 'approve:bbbbbbbbbbbb' }]);
    expect(approveActionIdentifier(HEAD_SHA).length).toBeLessThanOrEqual(20);
    expect(check.actions![0]!.label.length).toBeLessThanOrEqual(20);
    expect(check.actions![0]!.description.length).toBeLessThanOrEqual(40);
  });

  it('[GH-001] maps every unfinished state', () => {
    const of = (state: ReviewState, extra: object = {}) => renderPendingCheck({ state, headSha: HEAD_SHA, ...extra });
    expect(of('queued')).toMatchObject({ status: 'in_progress', title: 'Review queued' });
    expect(of('queued').conclusion).toBeUndefined();
    expect(of('running')).toMatchObject({ status: 'in_progress', title: 'Review in progress' });
    expect(of('running').conclusion).toBeUndefined();
    expect(of('cancelled', { reason: 'cancelled by a maintainer' })).toMatchObject({ status: 'completed', conclusion: 'cancelled' });
    expect(of('cancelled', { reason: 'cancelled by a maintainer' }).summary).toContain('cancelled by a maintainer');
    const superseded = of('superseded');
    expect(superseded).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect(superseded.summary).toContain('A newer commit replaced the review');
    const failed = of('failed', { failure: { code: 'provider_unavailable', stage: 'execute_preview', message: 'browser pool exhausted' } });
    expect(failed).toMatchObject({ status: 'completed', conclusion: 'failure', title: 'Review failed at execute_preview' });
    expect(failed.summary).toContain('stage `execute_preview` failed with error code `provider_unavailable`');
    expect(failed.summary).toContain('browser pool exhausted');
    const budget = of('budget_exhausted');
    expect(budget).toMatchObject({ status: 'completed', conclusion: 'neutral' });
    expect(budget.summary).toContain('Partial review');
    const auth = of('awaiting_human_auth', { humanAuth: { url: 'https://yomorai.example.com/auth/s1', expiresAt: '2026-11-30T11:00:00.000Z' } });
    expect(auth).toMatchObject({ status: 'completed', conclusion: 'action_required' });
    expect(auth.summary).toContain('[Open the sign-in session](https://yomorai.example.com/auth/s1)');
  });

  it('[GH-010] finished states carry Run again bound to the commit; waiting, live and replaced ones do not', () => {
    const of = (state: ReviewState) => renderPendingCheck({ state, headSha: HEAD_SHA });
    for (const state of ['cancelled', 'failed', 'budget_exhausted', 'succeeded'] as const) {
      expect(of(state).actions, state).toEqual([runAgainAction(HEAD_SHA)]);
      expect(of(state).summary, state).toContain('**Run again**');
    }
    for (const state of ['queued', 'running', 'superseded'] as const) expect(of(state).actions, state).toBeUndefined();
    expect(of('pending_approval').actions!.map((a) => a.label)).toEqual(['Approve bbbbbbb']);
    expect(runActionIdentifier(HEAD_SHA)).toBe('run:' + HEAD_SHA.slice(0, 16));
    // The pull request is named (a fork's check run lists none), leaving at least 7 characters of the SHA.
    expect(runActionIdentifier(HEAD_SHA, 7)).toBe('run:7:' + HEAD_SHA.slice(0, 14));
    // A number so long it would leave fewer than 7 characters of the SHA: the SHA alone (the check then names the PR).
    expect(runActionIdentifier(HEAD_SHA, 123456789)).toBe('run:' + HEAD_SHA.slice(0, 16));
    expect(parseRunActionIdentifier(runActionIdentifier(HEAD_SHA, 7))).toEqual({ prNumber: 7, shaPrefix: HEAD_SHA.slice(0, 14) });
    expect(parseRunActionIdentifier(runActionIdentifier(HEAD_SHA))).toEqual({ prNumber: null, shaPrefix: HEAD_SHA.slice(0, 16) });
    for (const bad of ['run:', 'run:7:abc', 'run:0:bbbbbbbb', 'run:x:bbbbbbbb', 'approve:bbbbbbbb', 'run:7:bbbbbbbz']) expect(parseRunActionIdentifier(bad), bad).toBeNull();
    for (const pr of [1, 99, 123456, 99999999]) expect(runActionIdentifier(HEAD_SHA, pr).length).toBeLessThanOrEqual(20);
    expect(runAgainAction(HEAD_SHA).label.length).toBeLessThanOrEqual(20);
    expect(runAgainAction(HEAD_SHA).description.length).toBeLessThanOrEqual(40);
    // An interim (still measuring) check has no button; nor a check without a known commit.
    expect(renderCheck(sampleReport(), { state: 'running' }, { interim: true }).actions).toBeUndefined();
    expect(renderPendingCheck({ state: 'failed', headSha: '' }).actions).toBeUndefined();
  });

  it('[GH-010] once a review of the commit exists, the not-reviewed check points to it and has no button', () => {
    const retired = renderNotReviewedCheck({ headSha: HEAD_SHA, prNumber: 7, reviewedIn: 'rev_9', dashboardUrl: DASHBOARD, repository: 'acme/shop' });
    expect(retired).toMatchObject({ status: 'completed', conclusion: 'neutral', title: 'Reviewed in the Yomorai check', actions: [] });
    expect(retired.summary).toContain(`](${DASHBOARD}/acme/shop/reviews/rev_9)`);
  });

  it('[GH-010, LIFE-010] a commit no trigger reviewed gets a neutral check saying why, with Run review; a refused press is explained', () => {
    expect(renderNotReviewedCheck({ headSha: HEAD_SHA, prNumber: 7 }).actions![0]!.identifier).toBe(runActionIdentifier(HEAD_SHA, 7));
    const check = renderNotReviewedCheck({ headSha: HEAD_SHA, reason: 'draft' });
    expect(check).toMatchObject({ status: 'completed', conclusion: 'neutral', title: 'Not reviewed yet: bbbbbbb' });
    expect(check.summary).toContain('the pull request is a draft');
    expect(check.summary).toContain('**Run review**');
    expect(check.summary).toContain('`/yomorai review`');
    expect(check.actions).toEqual([{ label: 'Run review', description: 'Review this commit now', identifier: runActionIdentifier(HEAD_SHA) }]);
    expect(renderNotReviewedCheck({ headSha: HEAD_SHA, reason: 'something_new' }).summary).toContain('no trigger of this repository matched it');
    const refused = renderNotReviewedCheck({ headSha: HEAD_SHA, reason: 'paths', refusal: { actor: 'wri-<b>wes</b>', message: 'Starting a review needs maintain permission.' } });
    expect(refused.summary).toContain('**Not started:**');
    expect(refused.summary).toContain('Starting a review needs maintain permission.');
    expect(refused.summary).not.toContain('<b>');
  });

  it('[GH-001] renderCheck delegates unfinished states using the review record', () => {
    const failed = renderCheck(sampleReport(), { state: 'failed', failure: { code: 'internal', message: 'boom', stage: 'compare' } });
    expect(failed).toMatchObject({ conclusion: 'failure', title: 'Review failed at compare' });
    expect(renderCheck(null, { state: 'running' })).toMatchObject({ status: 'in_progress' });
    expect(renderCheck(sampleReport(), { state: 'cancelled', cancelReason: 'closed' }).summary).toContain('closed');
  });
});

describe('publisher', () => {
  const setup = () => {
    const github = new FakeGitHub();
    github.setRepository('acme/shop').setPullRequest({ repository: 'acme/shop', number: 7, headSha: HEAD_SHA, baseSha: BASE_SHA });
    return github;
  };

  it('[GH-001] upserts one check run named Yomorai on the reviewed SHA', async () => {
    const github = setup();
    const publish = publisher(github, { dashboardUrl: DASHBOARD });
    const report = sampleReport();
    // The same review moves from in-progress to completed on one check run.
    await github.upsertCheckRun({ repository: 'acme/shop', headSha: HEAD_SHA, name: 'Yomorai', externalId: checkExternalId('rev_1'), ...renderPendingCheck({ state: 'running', headSha: HEAD_SHA }) });
    await publish({ report, reviewId: 'rev_1', target: report.target, partial: false });
    await publish({ report, reviewId: 'rev_1', target: report.target, partial: false });
    expect(github.checkRuns).toHaveLength(1);
    const run = github.checkRuns[0]!;
    expect(run).toMatchObject({ name: 'Yomorai', headSha: HEAD_SHA, externalId: 'yomorai:rev_1', status: 'completed', conclusion: 'failure', detailsUrl: `${DASHBOARD}/acme/shop/reviews/rev_1` });
    expect(run.history.map((h) => h.status)).toEqual(['in_progress', 'completed', 'completed']);
  });

  it('[GH-002] a second review edits the one comment and names the new SHA', async () => {
    const github = setup();
    const publish = publisher(github);
    const first = sampleReport();
    await publish({ report: first, reviewId: 'rev_1', target: first.target, partial: false });
    const [before] = github.commentsOn('acme/shop', 7);
    expect(before!.body).toContain('`bbbbbbb`');

    const newSha = 'c'.repeat(40);
    const second = sampleReport({ reviewId: 'rev_2', target: { ...first.target, headSha: newSha }, findings: [], conclusion: 'success' });
    await publish({ report: second, reviewId: 'rev_2', target: second.target, partial: false });
    const comments = github.commentsOn('acme/shop', 7);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.id).toBe(before!.id);
    expect(comments[0]!.body).toContain('`ccccccc`');
    expect(comments[0]!.body).not.toContain('`bbbbbbb`');
    expect(comments[0]!.body).toContain('<!-- yomorai:review -->');
    expect(github.checkRuns.map((c) => c.headSha)).toEqual([HEAD_SHA, newSha]);
  });

  it('[GH-001] every pending check is accepted by GitHub’s input rules', async () => {
    const github = setup();
    for (const state of ['pending_approval', 'queued', 'running', 'awaiting_human_auth', 'cancelled', 'superseded', 'failed', 'budget_exhausted'] as ReviewState[]) {
      await github.upsertCheckRun({ repository: 'acme/shop', headSha: HEAD_SHA, name: 'Yomorai', externalId: 'yomorai:' + state, ...renderPendingCheck({ state, headSha: HEAD_SHA }) });
    }
    expect(github.checkRuns).toHaveLength(8);
  });
});

describe('other formats', () => {
  it('[CLI-004] renderJson is stable under key order and round-trips through the schema', () => {
    const report = sampleReport();
    const shuffled = Object.fromEntries(Object.entries(report).reverse()) as typeof report;
    expect(renderJson(shuffled)).toBe(renderJson(report));
    expect(ReviewReport.parse(JSON.parse(renderJson(report)))).toEqual(ReviewReport.parse(report));
    expect(renderJson(report).indexOf('"baseline"')).toBeLessThan(renderJson(report).indexOf('"conclusion"'));
  });

  it('[CLI-004, CLI-007] renderText lists findings, gaps, skipped scenarios, cost and the exit code', () => {
    const report = sampleReport({
      evidenceGaps: [{ kind: 'ax_tree', environment: 'production', scenarioId: 'sc-1', checkpoint: 'final', reason: 'timeout' }],
      scenarios: [sampleScenario(), sampleScenario({ id: 'sc-2', name: 'Cart', status: 'skipped_limit', notes: ['limit'] })],
    });
    const text = renderText(report);
    expect(text).toContain('Findings (1)');
    expect(text).toMatch(/F-001\s+high\s+■ Confirmed regression\s+functional\s+\/checkout\s+desktop-1440\s+The Pay button is missing/);
    expect(text).toContain('AI assessment (reasoning-model-1):');
    expect(text).toContain('Evidence gaps (1)');
    expect(text).toMatch(/◌ Skipped \(left out by the scenario limit\)\s+Cart/);
    expect(text).toContain('Cost: $0.0123');
    expect(text).toContain('Exit code: 1 (findings at or above the failing threshold)');
    expect(text).not.toMatch(/\u001b/);
    expect(exitCodeFor(sampleReport({ findings: [], conclusion: 'success' })).code).toBe(0);
    // CLI-007: a partial review that compared something exits by its findings; one that compared nothing exits 3.
    expect(exitCodeFor(sampleReport({ findings: [], conclusion: 'neutral', partial: true, scenarios: [sampleScenario()] })).code).toBe(0);
    expect(exitCodeFor(sampleReport({ findings: [], conclusion: 'neutral', partial: true, scenarios: [sampleScenario({ status: 'preview_only' })] })).code).toBe(3);
  });
});

describe('status comment and links (GH-006, GH-007)', () => {
  const waiting = (dashboardUrl: string | null = DASHBOARD) => renderStatusComment({ state: 'pending_approval', headSha: HEAD_SHA, reviewId: 'rev_1', repository: 'acme/shop', dashboardUrl });

  it('[GH-006] a waiting review names the SHA, links to the Approve page, gives the command and a checkbox bound to the full SHA', () => {
    const body = waiting();
    expect(body).toContain('Waiting for approval');
    expect(body).toContain('`' + HEAD_SHA.slice(0, 7) + '`');
    expect(body).toContain('`' + HEAD_SHA + '`');
    expect(body).toContain(`[Approve in the dashboard](${DASHBOARD}/acme/shop/reviews/rev_1)`);
    expect(body).toContain('`/yomorai approve ' + HEAD_SHA.slice(0, 7) + '`');
    expect(body).toContain(approvalCheckboxLine(HEAD_SHA));
    // Who may approve depends on trust.minApproverPermission (write, maintain or admin), not on being a maintainer.
    expect(body).toContain('Someone with permission to approve must approve this exact commit');
    expect(body).not.toMatch(/maintainer must approve/i);
    expect(renderPendingCheck({ state: 'pending_approval', headSha: HEAD_SHA }).summary).toContain('Someone with permission to approve must approve commit');
    expect(body).toContain('<!-- yomorai:approve:' + HEAD_SHA + ' -->');
  });

  it('[GH-006] once approved the comment says the review runs, and who approved it', () => {
    const body = renderStatusComment({ state: 'running', headSha: HEAD_SHA, reviewId: 'rev_1', repository: 'acme/shop', dashboardUrl: DASHBOARD, approver: 'maint-mia', channel: 'comment' });
    expect(body).toContain('Review running');
    expect(body).toContain('approved by maint\\-mia');
    expect(body).not.toContain('[ ]');
    expect(body).toContain(`(${DASHBOARD}/acme/shop/reviews/rev_1)`);
    expect(renderStatusComment({ state: 'queued', headSha: HEAD_SHA, reviewId: 'rev_1', channel: 'policy' })).toContain('approved by the repository trust policy');
    expect(hasStatusComment('succeeded')).toBe(false);
    expect(hasStatusComment('pending_approval')).toBe(true);
  });

  it('[GH-006] recognises exactly one checkbox ticked from unticked, and nothing else', () => {
    const before = waiting();
    const after = before.replace('- [ ] Approve', '- [x] Approve');
    expect(tickedApproval(before, after)).toBe(HEAD_SHA);
    expect(tickedApproval(before, before)).toBeNull();
    // Unticking, or a box that was already ticked, is no command.
    expect(tickedApproval(after, before)).toBeNull();
    expect(tickedApproval(after, after)).toBeNull();
    // A box added already ticked (no unticked box before) is no command.
    expect(tickedApproval('no box', after)).toBeNull();
    // A line that only looks similar is not a checkbox.
    expect(tickedApproval(before.replace('<!-- yomorai:approve:', '<!-- other:'), after.replace('<!-- yomorai:approve:', '<!-- other:'))).toBeNull();
  });

  it('[GH-007] links open the review page of the repository in the dashboard', () => {
    expect(reviewLink('rev_1', { dashboardUrl: 'https://yomorai.example.workers.dev', repository: 'acme/shop' })).toBe('https://yomorai.example.workers.dev/acme/shop/reviews/rev_1');
    expect(reviewLink('rev_1', { dashboardUrl: 'https://yomorai.example.workers.dev/', repository: '../evil' })).toBe('https://yomorai.example.workers.dev/reviews/rev_1');
    expect(reviewLink('rev_1', { dashboardUrl: null, repository: 'acme/shop' })).toBeNull();
    expect(waiting(null)).not.toContain('](');
  });
});
