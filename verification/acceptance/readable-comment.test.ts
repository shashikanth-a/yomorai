/**
 * GH-009: the pull-request comment reads like a note from a reviewer. The fixture reproduces the first
 * self-hosted trial's report: an intended note added to the hero and the hero's content moving down by the
 * note's height, each on desktop and mobile; a margin change on a section the pull request does not touch;
 * six routes not planned; and a script the description does not mention.
 *
 * The rendered comment is kept in `fixtures/trial-comment.md`; run with UPDATE_FIXTURES=1 to rewrite it, and
 * read the result as the person it is for before committing.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commentImageCandidates, MAX_COMMENT_IMAGE_FINDINGS } from '@yomorai/engine';
import { elementUrl, fragmentText, renderCheck, renderComment } from '@yomorai/reporting';
import { ReviewReport, type Finding, type Scenario } from '@yomorai/schemas';
import { commentProblems, stringsOf } from '../../packages/reporting/src/testing.ts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'trial-comment.md');
const DASHBOARD = 'https://yomorai.example.dev';
const HEAD = '3f9c2a1' + '0'.repeat(33);
const BASE = '9e8d7c6' + '0'.repeat(33);
const MODEL = '@cf/google/gemma-3-12b-it';
// As the analysis words it: the note's text (50 characters) is shortened at a word.
const NOTE = 'Home › Hero ("Find the role worth moving for.") › note "Free while in beta — every feature, no card…"';
const HEADING = 'Home › Hero ("Find the role worth moving for.") › heading "Find the role worth moving for."';
const STEPS = 'Home › Section ("How it works") › list "Paste a role Compare offers Decide"';
const GENERIC = 'Check whether this change was meant; if so, describe it in the pull request.';

type Anchors = NonNullable<Finding['observation']['anchors']>;
const PREVIEW = 'https://3f9c2a1.offer-compass.pages.dev';
const PRODUCTION = 'https://offercompass.app';

function finding(id: string, viewport: string, over: Partial<Finding> & { summary: string; kind: string; location: string; selector: string; anchors?: Anchors }): Finding {
  const { summary, kind, location, selector, anchors, ...rest } = over;
  return {
    id,
    category: 'visual',
    classification: 'intended_change',
    severity: 'low',
    confidence: 0.8,
    route: '/',
    viewport,
    component: 'unknown',
    intentRef: 'I-1',
    productionEvidence: ['ev-p-' + id],
    previewEvidence: ['ev-v-' + id],
    observation: {
      id: 'obs-' + id,
      category: 'visual',
      kind,
      summary,
      route: '/',
      viewport,
      scenarioId: 'load-home-' + viewport,
      checkpoint: 'final',
      component: null,
      selector,
      region: { x: 120, y: 340, width: 600, height: 38 },
      location,
      ...(anchors ? { anchors } : {}),
      facts: {},
      productionEvidence: ['ev-p-' + id],
      previewEvidence: ['ev-v-' + id],
      deterministicFailure: false,
      environmentalCause: null,
      severityHint: 'low',
      completeness: 1,
      previewOnly: false,
    },
    assessment: { explanation: 'The note announces the free beta, which the description asks for.', model: MODEL, promptVersion: 'classify-v4', visualDescription: null },
    explanation: summary,
    recommendedAction: GENERIC,
    evidenceCompleteness: 1,
    environmentalCause: null,
    gate: { proposed: 'intended_change', proposedSeverity: 'low', decided: 'intended_change', decidedSeverity: 'low', rules: [] },
    ...rest,
  };
}

const scenario = (route: string, viewport = 'desktop-1440', status: Scenario['status'] = 'not_affected'): Scenario => ({
  id: 'load-' + (route === '/' ? 'home' : route.replace(/[^a-z]+/g, '-').replace(/^-|-$/g, '')) + '-' + viewport,
  name: 'Load ' + route,
  route,
  viewport,
  authProfile: null,
  sources: ['configured'],
  impact: 'configured',
  priority: 100,
  requires: [],
  steps: [{ action: 'navigate', path: route }],
  removedInProduction: [],
  productionStopBefore: null,
  status,
  notes: status === 'not_affected' ? ['not planned: the pull request does not affect this route'] : [],
});

const noteFinding = (id: string, viewport: string) =>
  finding(id, viewport, {
    kind: 'added_element',
    summary: 'note "Free while in beta — every feature, no card…" is visible in preview and absent in production',
    location: NOTE,
    selector: 'body/div[1]/main/section[1]/p[2]',
    anchors: { preview: { text: 'Free while in beta', textEnd: 'no card', id: 'hero' } },
  });
const shiftFinding = (id: string, viewport: string) =>
  finding(id, viewport, {
    kind: 'layout_shift',
    summary: 'heading "Find the role worth moving for." moved 37.69px down',
    location: HEADING,
    selector: 'body/div[1]/main/section[1]/h1',
    anchors: { production: { text: 'Find the role worth moving for.', textEnd: null, id: 'hero' }, preview: { text: 'Find the role worth moving for.', textEnd: null, id: 'hero' } },
    assessment: { explanation: 'heading "Find the role worth moving for." moved 37.69px down', model: MODEL, promptVersion: 'classify-v4', visualDescription: null },
  });
const marginFinding = (id: string, viewport: string) =>
  finding(id, viewport, {
    kind: 'style_change',
    classification: 'unintended_change',
    intentRef: 'none',
    summary: 'Spacing of <section> changed: margin-top 48px → 64.5px',
    location: STEPS,
    selector: 'body/div[1]/main/section[3]',
    anchors: { production: { text: null, textEnd: null, id: 'how-it-works' }, preview: { text: null, textEnd: null, id: 'how-it-works' } },
    assessment: { explanation: 'The extra space probably follows from the new note above it.', model: MODEL, promptVersion: 'classify-v4', visualDescription: null },
    recommendedAction: 'Confirm the larger gap above "How it works" is wanted; it is outside what the description covers.',
    gate: { proposed: 'intended_change', proposedSeverity: 'low', decided: 'unintended_change', decidedSeverity: 'low', rules: ['intent_ref_quote_not_found'] },
  });

export function trialReport(): ReviewReport {
  return ReviewReport.parse({
    reviewId: 'rev_trial01',
    target: { repository: 'maker/offer-compass', prNumber: 3, baseSha: BASE, headSha: HEAD },
    generatedAt: '2026-11-28T16:04:11.000Z',
    deployments: [
      { environment: 'production', url: PRODUCTION + '/', provider: 'static', deploymentId: 'prod', sha: null, source: 'static', readyAt: null },
      { environment: 'preview', url: PREVIEW + '/', provider: 'cloudflare-pages', deploymentId: 'pages-1', sha: HEAD, source: 'cloudflare-pages', readyAt: null },
    ],
    allowedOrigins: { production: [PRODUCTION], preview: ['https://*.offer-compass.pages.dev'] },
    baseline: 'unknown',
    intent: {
      summary: 'Adds a "Free while in beta" note under the hero heading.',
      items: [
        {
          id: 'I-1',
          kind: 'expected_visual_change',
          statement: 'A note "Free while in beta — every feature, no card" appears under the hero heading',
          basis: 'description',
          source: 'description',
          quote: 'Add a "Free while in beta — every feature, no card" note under the hero heading',
          routes: ['/'],
          components: ['hero'],
          categories: ['visual'],
        },
        {
          id: 'I-2',
          kind: 'intended_change',
          statement: 'Adds scripts/build-id.mjs, which writes the commit SHA to /build-id at build time',
          basis: 'diff',
          source: 'diff',
          quote: 'scripts/build-id.mjs',
          routes: [],
          components: [],
          categories: [],
        },
      ],
      affectedRoutes: [],
      affectedComponents: [{ file: 'src/components/Hero.astro', name: 'Hero', impact: 'direct', changeKind: 'modified' }],
      dataDependencies: [],
      navigation: [],
      uncertainty: {
        level: 'medium',
        reasons: ['Application files changed but no route could be linked to them.; Routes reached by the changed files is empty'],
        openQuestions: ['Is the build-id script meant to ship with this change?'],
      },
      suspiciousContent: [],
      inferredBy: { model: '@cf/zai-org/glm-4.7-flash', promptVersion: 'intent-v6' },
    },
    scenarios: [scenario('/', 'desktop-1440', 'compared'), scenario('/', 'mobile-390', 'compared'), ...['/about', '/pricing', '/jobs', '/jobs/[id]', '/blog', '/contact'].map((r) => scenario(r))],
    findings: [
      noteFinding('F-001', 'desktop-1440'),
      shiftFinding('F-002', 'desktop-1440'),
      marginFinding('F-003', 'desktop-1440'),
      noteFinding('F-005', 'mobile-390'),
      shiftFinding('F-006', 'mobile-390'),
      marginFinding('F-007', 'mobile-390'),
    ],
    evidenceGaps: [],
    performance: [],
    categories: { visual: { status: 'completed' }, dom: { status: 'completed' }, accessibility: { status: 'completed' }, performance: { status: 'not_requested' } },
    ignoredRuntimeEvents: [],
    maskedRegions: [],
    testCandidates: 0,
    partial: false,
    partialReasons: [],
    conclusion: 'success',
    costUsd: 0.0041,
    commentImages: [],
  });
}

const IMAGES = {
  'F-003': { production: DASHBOARD + '/api/comment-images/crop-a/1767225600/' + 'A'.repeat(43), preview: DASHBOARD + '/api/comment-images/crop-b/1767225600/' + 'B'.repeat(43) },
};

/** The part a reader sees without opening anything collapsed. */
const visible = (body: string) => body.replace(/<details>[\s\S]*?<\/details>/g, '');

describe('a readable pull-request comment', () => {
  const body = renderComment(trialReport(), { dashboardUrl: DASHBOARD, images: IMAGES });

  it('[GH-009] matches the reviewed rendering of the trial report', () => {
    if (process.env.UPDATE_FIXTURES === '1') writeFileSync(FIXTURE, body + '\n');
    expect(body + '\n').toBe(readFileSync(FIXTURE, 'utf8'));
  });

  it('[GH-009] opens with one verdict sentence that agrees with the counts', () => {
    const lines = body.split('\n').filter((l) => l.startsWith('**'));
    expect(lines[0]).toBe("**⚠️ Worth a look:** 1 change the pull request doesn't describe (not serious enough to fail the check). The 2 changes it describes look as intended.");
    expect(body).not.toContain('threshold');
    // The header names the comparison; what production runs is explained where it matters.
    expect(body).toContain('Commit `3f9c2a1` compared with production (base `9e8d7c6`)\n');
    expect(visible(body)).not.toMatch(/built from|unknown/);
    expect(body).toContain("Production's commit is unknown, so differences in parts this pull request doesn't touch may come from production being older than the base.");
    // No green verdict next to an unintended change, and no symbol tally at the top.
    expect(body).not.toContain('✅');
    expect(visible(body)).not.toMatch(/■ \d|▲ \d|◌ \d+ inconclusive/);
    expect(renderCheck(trialReport(), { state: 'succeeded' }).summary).toContain(lines[0]);
  });

  it('[GH-009] merges viewports, locates by breadcrumb and keeps selectors and markup out of sight', () => {
    expect(visible(body)).toContain('on desktop and mobile');
    // The note is one item: its link, what was observed and the description's words, once each.
    const noteLines = visible(body)
      .split('\n')
      .filter((l) => l.includes('› note "Free while in beta'));
    expect(noteLines).toHaveLength(1);
    expect(noteLines[0]!.match(/Free while in beta — every feature/g)).toHaveLength(3);
    expect(visible(body)).toContain('Home › Section \\("How it works"\\)');
    expect(visible(body)).toContain('about 65 px');
    expect(visible(body)).not.toMatch(/\d+\.\d+ ?px/);
    expect(body).not.toContain('&lt;');
    expect(visible(body)).not.toContain('body/div[');
    expect(visible(body)).not.toContain('Selector:');
  });

  it('[GH-009] lists the pages not checked on one line and names each model once', () => {
    const notPlanned = body.split('\n').filter((l) => l.includes('/pricing'));
    expect(notPlanned).toHaveLength(1);
    for (const r of ['/about', '/jobs', '/blog', '/contact']) expect(notPlanned[0]).toContain('`' + r + '`');
    // Model ids are escaped like any text (the @ cannot mention anyone), so they are counted by their name.
    expect(body.split('gemma').length - 1).toBe(1);
    expect(body).not.toContain('AI assessment (');
    expect(body).not.toContain('.;');
  });

  it('[GH-009] keeps rule names, intent ids and finding ids out of sight, and never cuts a word', () => {
    const seen = visible(body);
    expect(seen).not.toMatch(/quote not found|intent ref|intent_ref/i);
    expect(seen).toContain("but Yomorai couldn't confirm it: the description doesn't mention it.");
    expect(seen).not.toMatch(/`I-\d+`|`F-\d+`|\bI-\d+/);
    // GH-011: finding ids appear only as the labels of their evidence links, one per viewport.
    expect(body).toContain(
      `[desktop F-003](${DASHBOARD}/maker/offer-compass/reviews/rev_trial01/findings/F-003) · [mobile F-007](${DASHBOARD}/maker/offer-compass/reviews/rev_trial01/findings/F-007)`,
    );
    expect(body).not.toMatch(/`F-\d+`/);
    expect(body).toContain('`intent_ref_quote_not_found`');
    // Every ellipsis follows a whole word of the original text.
    expect(seen).not.toContain('no c…');
    for (const m of seen.matchAll(/(\S+)…/g)) expect(['card', 'card"', 'card\\"', 'beta']).toContain(m[1]!.replace(/^.*?([A-Za-z\\"]+)$/, '$1'));
  });

  it('[GH-009] lists each intended change on one line, quoting the description instead of an id', () => {
    const intended = visible(body).split('### ● As intended')[1]!.split('###')[0]!;
    const items = intended.split('\n').filter((l) => l.trim().length > 0);
    expect(items).toHaveLength(2);
    expect(items.every((l) => l.startsWith('- ● ['))).toBe(true);
    expect(items[0]).toContain('Described in the PR: “Add a "Free while in beta — every feature, no card" note under the hero heading”');
    // "Matches the description" adds nothing, so that AI line is not shown.
    expect(intended).not.toContain('AI assessment');
  });

  it('[GH-009] shows no generic suggestion on intent-linked findings, and says when the AI and the decision differ', () => {
    expect(body).not.toContain(GENERIC.slice(0, 40));
    // An undecided change that is linked to an intent item gets no suggestion either.
    const report = trialReport();
    const linked = { ...report, findings: report.findings.map((f) => (f.id === 'F-002' ? { ...f, classification: 'inconclusive' as const } : f)) };
    const linkedBody = renderComment(linked, { dashboardUrl: DASHBOARD });
    expect(linkedBody).toContain('◌ Inconclusive');
    expect(linkedBody).not.toContain(GENERIC.slice(0, 40));
    expect(body).toContain("The AI thinks this matches the pull request's intent, but Yomorai couldn't confirm it");
    expect(body).toContain('### Also in this PR, not in the description');
    expect(body).toContain('- Adds `scripts/build-id.mjs`, which writes');
  });

  it('[GH-009] links each location to the element in preview and production, and to the dashboard', () => {
    expect(body).toContain(`[Home › Section \\("How it works"\\) › list "Paste a role Compare offers Decide"](${PREVIEW}/#how-it-works) · [production](${PRODUCTION}/#how-it-works)`);
    // An added element exists only in preview: no production link.
    const note = body.split('\n').find((l) => l.includes('note "Free while in beta'))!;
    expect(note).toContain(`(${PREVIEW}/#:~:text=Free%20while%20in%20beta,no%20card)`);
    expect(note).not.toContain('[production]');
    expect(note).toContain(`[dashboard](${DASHBOARD}/maker/offer-compass/reviews/rev_trial01/findings/F-001)`);
  });

  it('[GH-011] passes the comment hygiene check, as does its check run', () => {
    const sources = stringsOf(trialReport());
    expect(commentProblems(body, { dashboard: true, sources })).toEqual([]);
    const check = renderCheck(trialReport(), { state: 'succeeded' }, { dashboardUrl: DASHBOARD });
    for (const text of [check.title, check.summary, check.text ?? '']) expect(commentProblems(text, { dashboard: true, sources })).toEqual([]);
  });

  it('[GH-008] shows production and preview crops side by side under the finding', () => {
    expect(body).toContain('| Production | Preview |');
    expect(body).toContain(`![Production, desktop](${IMAGES['F-003'].production})`);
    expect(renderComment(trialReport(), { dashboardUrl: DASHBOARD })).not.toContain('![');
  });

  it('[GH-008] crops at most 10 findings, the most severe first; intended, environmental and informational findings get none', () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      finding('F-' + String(i + 10).padStart(3, '0'), 'desktop-1440', {
        summary: 'Changed ' + i,
        kind: 'spacing_change',
        location: 'Home › section ' + i,
        selector: 'section:nth-of-type(' + (i + 1) + ')',
        classification: i === 0 ? 'confirmed_regression' : 'unintended_change',
        severity: i === 0 ? 'high' : 'medium',
      }),
    );
    const left = [
      finding('F-090', 'desktop-1440', { summary: 'Intended', kind: 'added_element', location: 'Home › a', selector: 'p', classification: 'intended_change', severity: 'low' }),
      finding('F-091', 'desktop-1440', { summary: 'Environment', kind: 'spacing_change', location: 'Home › b', selector: 'div', classification: 'environmental_difference', severity: 'low' }),
      finding('F-092', 'desktop-1440', { summary: 'Info', kind: 'spacing_change', location: 'Home › c', selector: 'span', classification: 'unintended_change', severity: 'info' }),
    ];
    // No scenario here ran signed in (GH-008 excludes those; tested in comment-images.test.ts).
    const picked = commentImageCandidates([...left, ...many], () => false);
    expect(MAX_COMMENT_IMAGE_FINDINGS).toBe(10);
    expect(picked).toHaveLength(10);
    expect(picked[0]!.id).toBe('F-010');
    for (const id of ['F-090', 'F-091', 'F-092'])
      expect(
        picked.some((f) => f.id === id),
        id,
      ).toBe(false);
  });
});

describe('links to the element (GH-009)', () => {
  const report = trialReport();
  const [note, shift, margin] = [report.findings[0]!, report.findings[1]!, report.findings[2]!];
  const withAnchor = (f: Finding, anchor: Anchors['preview']) => ({ ...f, observation: { ...f.observation, anchors: { preview: anchor, production: anchor } } });

  it('[GH-009] encodes text fragments, including the characters the directive reserves', () => {
    expect(fragmentText('Free-ish, fast & "new" (beta)')).toBe('Free%2Dish%2C%20fast%20%26%20%22new%22%20%28beta%29');
    const url = elementUrl(report, withAnchor(shift, { text: 'Plans & pricing - 50%, now', textEnd: null, id: 'x' }), 'preview');
    expect(url).toBe(PREVIEW + '/#:~:text=Plans%20%26%20pricing%20%2D%2050%25%2C%20now');
  });

  it('[GH-009] falls back to the nearest id, then to the page', () => {
    expect(elementUrl(report, margin, 'production')).toBe(PRODUCTION + '/#how-it-works');
    expect(elementUrl(report, withAnchor(shift, { text: null, textEnd: null, id: null }), 'preview')).toBe(PREVIEW + '/');
    expect(elementUrl(report, { ...shift, route: '/jobs/42', observation: { ...shift.observation, anchors: undefined } }, 'production')).toBe(PRODUCTION + '/jobs/42');
  });

  it('[GH-009] links an added element only in preview and a removed one only in production', () => {
    expect(elementUrl(report, note, 'preview')).not.toBeNull();
    expect(elementUrl(report, note, 'production')).toBeNull();
    const removed = { ...note, observation: { ...note.observation, kind: 'missing_element', anchors: { production: { text: 'Old banner', textEnd: null, id: null } } } };
    expect(elementUrl(report, removed, 'production')).toBe(PRODUCTION + '/#:~:text=Old%20banner');
    expect(elementUrl(report, removed, 'preview')).toBeNull();
  });

  it('[GH-009] links nowhere outside the configured origins', () => {
    const outside = { ...report, allowedOrigins: { production: ['https://other.example'], preview: ['https://*.other.pages.dev'] } };
    expect(elementUrl(outside, shift, 'production')).toBeNull();
    expect(elementUrl(outside, shift, 'preview')).toBeNull();
    // Two labels under the wildcard are not one.
    const deep = { ...report, deployments: report.deployments.map((d) => (d.environment === 'preview' ? { ...d, url: 'https://a.b.offer-compass.pages.dev/' } : d)) };
    expect(elementUrl(deep, shift, 'preview')).toBeNull();
    expect(elementUrl({ ...report, allowedOrigins: undefined }, shift, 'preview')).toBeNull();
    expect(elementUrl(report, { ...shift, route: '//evil.example/x' }, 'preview')).toBeNull();
  });

  it('[GH-009, DEPLOY-007] matches origins exactly as the configuration does: a shared-domain pattern links nowhere, even if a stored report carries one', () => {
    const shared = {
      ...report,
      deployments: report.deployments.map((d) => (d.environment === 'preview' ? { ...d, url: 'https://offer-compass.pages.dev/' } : d)),
      allowedOrigins: { ...report.allowedOrigins!, preview: ['https://*.pages.dev'] },
    };
    expect(elementUrl(shared, shift, 'preview')).toBeNull();
    const vercel = {
      ...report,
      deployments: report.deployments.map((d) => (d.environment === 'preview' ? { ...d, url: 'https://shop-git-x.vercel.app/' } : d)),
      allowedOrigins: { ...report.allowedOrigins!, preview: ['https://*.vercel.app'] },
    };
    expect(elementUrl(vercel, shift, 'preview')).toBeNull();
    // The project's own Pages subdomain links as before.
    expect(elementUrl(report, shift, 'preview')).toMatch(/^https:\/\/3f9c2a1\.offer-compass\.pages\.dev\//);
  });
});
