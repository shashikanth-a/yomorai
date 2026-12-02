/**
 * GH-011: the report behind the comment a live deployment (0.0.4) posted on a real pull request, reconstructed.
 *
 * The pull request adds "Free while in beta · No credit card" under the hero's **Start mapping** and **How it
 * works** buttons (its description says so in Markdown bold) and, without saying so, adds a build-id script to
 * the build. Production's commit was unknown. On desktop and mobile the note was added (linked to the
 * description by its text) and the hero's content block moved up by the note's height (linked as its
 * consequence); the DOM analysis counted one more plain element, an informational difference the AI read as
 * the intended note. Three routes the pull request does not touch were not planned. The intent model's open
 * question quoted the build script with its ampersands as character references.
 */
import { ReviewReport, type Finding, type Scenario } from '@yomorai/schemas';

export const TIDRU_DASHBOARD = 'https://yomorai.example.workers.dev';
const HEAD = '3b4218b' + '1'.repeat(33);
const BASE = '49b6659' + '2'.repeat(33);
const PREVIEW = 'https://preview.tidru-landing.pages.dev';
const PRODUCTION = 'https://gotidru.com';
const MODEL = '@cf/zai-org/glm-5.3';
const HERO = 'Home › Section ("Find the role worth moving for.")';
const NOTE = 'Free while in beta · No credit card';
const DESCRIPTION = "Adds a short note under the hero's **Start mapping** and **How it works** buttons.";

type Over = Partial<Finding> & { kind: string; summary: string; location?: string; anchors?: Finding['observation']['anchors']; category?: Finding['category'] };

function finding(id: string, viewport: string, over: Over): Finding {
  const { kind, summary, location, anchors, category = 'visual', ...rest } = over;
  return {
    id,
    category,
    classification: 'intended_change',
    severity: 'low',
    confidence: 0.85,
    route: '/',
    viewport,
    component: 'unknown',
    intentRef: 'I-3',
    productionEvidence: ['ev-p-' + id],
    previewEvidence: ['ev-v-' + id],
    observation: {
      id: 'obs-' + id,
      category,
      kind,
      summary,
      route: '/',
      viewport,
      scenarioId: 'load-home-' + viewport,
      checkpoint: 'final',
      component: null,
      selector: '/html[1]/body[1]/div[1]/main[1]/section[1]/div[1]',
      region: { x: 120, y: 300, width: 640, height: 220 },
      ...(location ? { location } : {}),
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
    assessment: null,
    explanation: summary,
    recommendedAction: 'Check whether this change was meant; if so, describe it in the pull request.',
    evidenceCompleteness: 1,
    environmentalCause: null,
    gate: { proposed: 'intended_change', proposedSeverity: 'low', decided: 'intended_change', decidedSeverity: 'low', rules: [] },
    ...rest,
  };
}

const shift = (id: string, viewport: string, cause: string) =>
  finding(id, viewport, {
    kind: 'layout_shift',
    summary: '<div> moved 37.69px up',
    location: HERO + ' › content block (hero__content)',
    anchors: { production: { text: null, textEnd: null, id: 'main' }, preview: { text: null, textEnd: null, id: 'main' } },
    intentLink: { method: 'consequence', intentItemId: 'I-3', quote: null, proposer: null, cause },
    assessment: {
      explanation:
        'The hero content container shifted up and grew by the height of the new note, consistent with adding the beta note below the hero buttons. This matches the expected visual change on the home page hero.',
      model: MODEL,
      promptVersion: 'classify-v4',
      visualDescription: null,
    },
  });

const note = (id: string, viewport: string) =>
  finding(id, viewport, {
    kind: 'added_element',
    summary: `p "${NOTE}" is visible in preview and absent in production`,
    location: `${HERO} › text "${NOTE}"`,
    anchors: { preview: { text: NOTE, textEnd: null, id: 'main' } },
    intentLink: { method: 'text', intentItemId: 'I-3', quote: NOTE, proposer: null, cause: null },
    assessment: {
      explanation: `The added paragraph '${NOTE}' under the hero buttons is exactly the note the PR intends to add on the home page.`,
      model: MODEL,
      promptVersion: 'classify-v4',
      visualDescription: null,
    },
  });

const domCount = (id: string, viewport: string) =>
  finding(id, viewport, {
    category: 'dom',
    kind: 'structure_change',
    summary: '0 non-semantic element(s) removed and 1 added in preview',
    classification: 'unintended_change',
    severity: 'info',
    intentRef: 'none',
    assessment: {
      explanation: 'Exactly one non-semantic node (the new paragraph) was added, matching the intended DOM addition of the note.',
      model: MODEL,
      promptVersion: 'classify-v4',
      visualDescription: null,
    },
    gate: { proposed: 'intended_change', proposedSeverity: 'info', decided: 'unintended_change', decidedSeverity: 'info', rules: ['intent_ref_category_mismatch'] },
  });

const scenario = (route: string, viewport: string, status: Scenario['status']): Scenario => ({
  id: 'load-' + (route === '/' ? 'home' : route.slice(1)) + '-' + viewport,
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
  notes: status === 'not_affected' ? ['not planned: the pull request does not affect this route and it is not configured as critical'] : [],
});

export function tidruReport(): ReviewReport {
  return ReviewReport.parse({
    reviewId: 'rev_1m8w99201y6zpw06ad2',
    target: { repository: 'maker/tidru-landing', prNumber: 4, baseSha: BASE, headSha: HEAD },
    generatedAt: '2026-12-02T21:08:48.229Z',
    deployments: [
      { environment: 'production', url: PRODUCTION + '/', provider: 'static', deploymentId: 'prod', sha: null, source: 'static', readyAt: null },
      { environment: 'preview', url: PREVIEW + '/', provider: 'cloudflare-pages', deploymentId: 'pages-1', sha: HEAD, source: 'cloudflare-pages', readyAt: null },
    ],
    allowedOrigins: { production: [PRODUCTION], preview: [PREVIEW] },
    baseline: 'unknown',
    intent: {
      summary:
        'This PR adds a small muted note reading "Free while in beta · No credit card" below the hero\'s Start mapping and How it works buttons on the home page, plus a build-id tooling change not described in the title or description.',
      items: [
        {
          id: 'I-1',
          kind: 'intended_change',
          statement: 'Say the beta is free under the hero buttons',
          basis: 'title',
          source: 'title',
          quote: 'Say the beta is free under the hero buttons',
          routes: ['/'],
          components: [],
          categories: [],
        },
        {
          id: 'I-2',
          kind: 'intended_change',
          statement: 'Adds tools/build-id.mjs and runs it after the build, which writes the commit to /build-id',
          basis: 'diff',
          source: 'diff',
          quote: 'tools/build-id.mjs',
          routes: [],
          components: [],
          categories: [],
        },
        { id: 'I-3', kind: 'intended_change', statement: DESCRIPTION, basis: 'description', source: 'description', quote: DESCRIPTION, routes: ['/'], components: ['Hero'], categories: ['visual'] },
        {
          id: 'I-4',
          kind: 'expected_visual_change',
          statement: 'The home page hero gains one small line of muted text below the buttons on desktop and mobile.',
          basis: 'description',
          source: 'description',
          quote: null,
          routes: ['/'],
          components: ['Hero'],
          categories: ['visual'],
        },
        {
          id: 'I-5',
          kind: 'must_remain_unchanged',
          statement: 'Nothing else on the page should change.',
          basis: 'description',
          source: 'description',
          quote: null,
          routes: ['/'],
          components: [],
          categories: [],
        },
      ],
      affectedRoutes: [],
      affectedComponents: [{ file: 'src/components/Hero.tsx', name: 'Hero', impact: 'direct', changeKind: 'modified' }],
      dataDependencies: [],
      navigation: [],
      uncertainty: {
        level: 'medium',
        reasons: [
          'Application files changed but no route could be linked to them.',
          "The diff also modifies package.json's build script and adds tools/build-id.mjs, which the title and description do not mention.",
          "Routes reached by the changed files is empty, so the route list for the hero change is inferred from the description's reference to the home page hero.",
        ],
        openQuestions: [
          'Which routes render the changed modules?',
          'Is the build script change ("tsc -b &amp;&amp; vite build &amp;&amp; node tools/build-id.mjs") and the new tools/build-id.mjs file intended as part of this PR, or leftover tooling that should be reviewed separately?',
        ],
      },
      suspiciousContent: [],
      inferredBy: { model: MODEL, promptVersion: 'intent-v7' },
    },
    scenarios: [
      scenario('/', 'desktop-1440', 'compared'),
      scenario('/', 'mobile-390', 'compared'),
      ...['/privacy', '/terms', '/support'].flatMap((r) => [scenario(r, 'desktop-1440', 'not_affected'), scenario(r, 'mobile-390', 'not_affected')]),
    ],
    findings: [
      shift('F-001', 'desktop-1440', 'obs-F-002'),
      note('F-002', 'desktop-1440'),
      domCount('F-003', 'desktop-1440'),
      shift('F-004', 'mobile-390', 'obs-F-005'),
      note('F-005', 'mobile-390'),
      domCount('F-006', 'mobile-390'),
    ],
    evidenceGaps: [],
    performance: [],
    categories: {
      visual: { status: 'completed' },
      dom: { status: 'completed' },
      accessibility: { status: 'completed' },
      functional: { status: 'completed' },
      performance: { status: 'skipped', reason: 'no routes are configured for performance measurement' },
      runtime: { status: 'completed' },
    },
    ignoredRuntimeEvents: [],
    maskedRegions: [],
    testCandidates: 0,
    partial: false,
    partialReasons: [],
    conclusion: 'success',
    costUsd: 0.0336,
    commentImages: [],
  });
}
