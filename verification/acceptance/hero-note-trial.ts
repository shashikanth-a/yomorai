/**
 * The first hosted trial's review, reconstructed (CLASS-017, CLASS-018, CLASS-019).
 *
 * A pull request adds "Free while in beta · No credit card" under the hero's buttons. Production's commit
 * was unknown (no `readiness.buildIdPath`), the routes framework was `none`, and the changed file could not
 * be linked to any route. The trial filed the note, and the hero moving up by the note's height, as
 * unintended changes. The snapshots below reproduce the geometry the trial recorded: the hero content
 * container moved 37.69px up, and the note is 21.69px tall with a 16px top margin (37.69px). A section the
 * description does not mention differs by its bottom margin; the changed file cannot be placed on a route, so
 * it may reach that section (CLASS-019: no production drift).
 */
import { encodePng } from '@yomorai/analysis-visual';
import { ManualClock, SequentialIds, type BrowserProvider, type ExecutionRequest, type ExecutionResult, type ModelProvider, type ModelRequest } from '@yomorai/core';
import { RepoConfig, YomoraiError, type DomNode, type DomSnapshot, type PullRequestInfo } from '@yomorai/schemas';
import { createLocalEngine } from '../../packages/adapters-node/src/local.ts';

export const NOTE = 'Free while in beta · No credit card';
export const SHIFT = 37.69;
const NOTE_HEIGHT = 21.69;
const NOTE_MARGIN = 16;

const png = encodePng({ width: 8, height: 8, data: new Uint8Array(8 * 8 * 4).fill(240) });

type Spec = { tag: string; path: string; parent: number | null; box: DomNode['box']; text?: string; extra?: Partial<DomNode> };

const HERO = '/html[1]/body[1]/main[1]/section[1]';
const CONTENT = HERO + '/div[1]';

/** The page in one environment. `preview` adds the note and moves the hero content up by its height. */
export function heroPage(environment: 'production' | 'preview', width: number): DomSnapshot {
  const up = environment === 'preview' ? SHIFT : 0;
  const w = Math.min(800, width - 32);
  const x = (width - w) / 2;
  const specs: Spec[] = [
    { tag: 'html', path: '/html[1]', parent: null, box: { x: 0, y: 0, width, height: 1300 } },
    { tag: 'body', path: '/html[1]/body[1]', parent: 0, box: { x: 0, y: 0, width, height: 1300 } },
    { tag: 'main', path: '/html[1]/body[1]/main[1]', parent: 1, box: { x: 0, y: 0, width, height: 1300 } },
    { tag: 'section', path: HERO, parent: 2, box: { x: 0, y: 0, width, height: 700 }, extra: { attrs: { class: 'hero' } } },
    // The hero content is anchored to the bottom of the hero: it grows upwards by what is added to it.
    { tag: 'div', path: CONTENT, parent: 3, box: { x, y: 250 - up, width: w, height: 200 + up }, extra: { attrs: { class: 'hero-content' } } },
    { tag: 'h1', path: CONTENT + '/h1[1]', parent: 4, box: { x, y: 250 - up, width: w, height: 80 }, text: 'Map your codebase', extra: { role: 'heading', name: 'Map your codebase' } },
    { tag: 'div', path: CONTENT + '/div[1]', parent: 4, box: { x, y: 346 - up, width: w, height: 48 } },
    {
      tag: 'a',
      path: CONTENT + '/div[1]/a[1]',
      parent: 6,
      box: { x, y: 346 - up, width: 160, height: 48 },
      text: 'Start mapping',
      extra: { interactive: true, role: 'link', name: 'Start mapping', attrs: { href: '/map' } },
    },
    {
      tag: 'a',
      path: CONTENT + '/div[1]/a[2]',
      parent: 6,
      box: { x: x + 180, y: 346 - up, width: 160, height: 48 },
      text: 'How it works',
      extra: { interactive: true, role: 'link', name: 'How it works', attrs: { href: '#how' } },
    },
  ];
  if (environment === 'preview')
    specs.push({
      tag: 'p',
      path: CONTENT + '/p[1]',
      parent: 4,
      box: { x, y: 394 - up + NOTE_MARGIN, width: w, height: NOTE_HEIGHT },
      text: NOTE,
      extra: { attrs: { class: 'hero-note' }, styles: { 'margin-top': NOTE_MARGIN + 'px', 'margin-bottom': '0px', color: 'rgb(120, 120, 120)' } },
    });
  // A section the pull request does not touch: only its bottom margin differs (production drift).
  specs.push({
    tag: 'section',
    path: '/html[1]/body[1]/main[1]/section[2]',
    parent: 2,
    box: { x: 0, y: 700, width, height: 500 },
    text: 'Everything you need to understand a codebase',
    extra: { attrs: { class: 'features' }, styles: { 'margin-bottom': environment === 'preview' ? '96px' : '64px' } },
  });
  const nodes: DomNode[] = specs.map((s, id) => ({
    id,
    parent: s.parent,
    depth: s.path.split('/').length - 2,
    tag: s.tag,
    attrs: {},
    text: s.text ?? '',
    box: s.box,
    visible: true,
    interactive: false,
    role: null,
    name: null,
    styles: {},
    path: s.path,
    ...s.extra,
  }));
  return { url: 'https://x/', title: 'Atlas', viewport: { width, height: 900 }, document: { width, height: 1300 }, nodes, truncated: false };
}

export function heroBrowser(): BrowserProvider & { executions: ExecutionRequest[] } {
  const executions: ExecutionRequest[] = [];
  return {
    name: 'scripted',
    executions,
    async execute(req: ExecutionRequest): Promise<ExecutionResult> {
      executions.push(req);
      const width = req.scenario.viewport.startsWith('mobile') ? 390 : 1440;
      const dom = heroPage(req.environment === 'preview' ? 'preview' : 'production', width);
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
        runtime: [],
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

/** The trial's description: it quotes the note (with an HTML entity, as written in the pull request). */
export const BODY_QUOTING_NOTE = [
  'Adds "Free while in beta &middot; No credit card" under the hero\'s Start mapping and How it works buttons.',
  '',
  'The home page hero gains one small line of muted text below the buttons on desktop and mobile.',
  '',
  'Also makes in-page scrolling smooth.',
].join('\n');

/**
 * The same change described without the note's text: only a model can link it, and code must verify. The
 * sentence names the note ("note"), as the page's own class does (`hero-note`): that makes a model's link relevant.
 */
export const BODY_WITHOUT_NOTE = [
  "Adds a short note under the hero's Start mapping and How it works buttons.",
  '',
  'The home page hero gains one small line of muted text below the buttons on desktop and mobile.',
  '',
  'Also makes in-page scrolling smooth.',
].join('\n');

/** The intent items the trial's model produced (I-1 is the title's, derived without a model). */
export function intentReply(body: string): string {
  const first = body.split('\n')[0]!;
  return JSON.stringify({
    summary: 'Adds a short beta note under the hero buttons and smooths in-page scrolling.',
    items: [
      {
        kind: 'intended_change',
        statement: 'In-page scrolling becomes smooth.',
        basis: 'description',
        quote: 'Also makes in-page scrolling smooth',
        routes: [],
        components: ['scroll'],
        categories: ['functional'],
      },
      {
        kind: 'expected_visual_change',
        statement: first,
        basis: 'description',
        quote: first.replace(/\.$/, ''),
        routes: [],
        components: [],
        categories: ['visual'],
      },
      {
        kind: 'expected_visual_change',
        statement: 'The home page hero gains one small line of muted text below the buttons on desktop and mobile.',
        basis: 'description',
        quote: 'The home page hero gains one small line of muted text below the buttons on desktop and mobile',
        routes: ['/'],
        components: [],
        categories: ['visual'],
      },
    ],
    uncertainty: { level: 'medium', reasons: ['Application files changed but no route could be linked to them.'], openQuestions: [] },
    speculativeRoutes: [],
  });
}

const textOf = (r: ModelRequest) =>
  r.messages
    .flatMap((m) => m.content)
    .map((c) => (c.type === 'text' ? c.text : ''))
    .join('\n');

/** The trial's reasoning model: the intent items above, and "unintended" for every difference it is shown. */
export function trialReasoner(body: string, regressionKinds: readonly string[] = []): ModelProvider & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    provider: 'scripted',
    model: 'scripted-reasoner',
    requests,
    async complete(request: ModelRequest) {
      requests.push(request);
      if (request.system.includes('state what this pull request intends')) return { text: intentReply(body), model: 'scripted-reasoner', usage: { inputTokens: 400, outputTokens: 200 } };
      const ids = [...textOf(request).matchAll(/"id": "(O-\d+)"/g)].map((m) => m[1]!);
      // The kind the request shows for each observation, for a classifier that calls some kinds regressions.
      const kinds = new Map([...textOf(request).matchAll(/"id": "(O-\d+)",[^}]*?"kind": "([a-z_]+)"/g)].map((m) => [m[1]!, m[2]!]));
      return {
        text: JSON.stringify({
          proposals: ids.map((id) => ({
            observationId: id,
            classification: regressionKinds.includes(kinds.get(id) ?? '') ? 'confirmed_regression' : 'unintended_change',
            severity: 'medium',
            confidence: 0.6,
            intentRef: null,
            explanation: 'The pull request may intend this, but the changed files reach no route.',
            recommendedAction: 'Check it.',
            evidenceRefs: [],
          })),
        }),
        model: 'scripted-reasoner',
        usage: { inputTokens: 400, outputTokens: 80 },
      };
    },
    async probe() {
      return { reachable: true, modelFound: true, imageInput: false, jsonOutput: true, detail: '' };
    },
  };
}

/** A linker whose replies are computed from the request it gets, recording every request. */
export function scriptedLinker(reply: (request: ModelRequest, text: string) => object, name = 'scripted-linker'): ModelProvider & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    provider: 'scripted',
    model: name,
    requests,
    async complete(request: ModelRequest) {
      requests.push(request);
      return { text: JSON.stringify(reply(request, textOf(request))), model: name, usage: { inputTokens: 300, outputTokens: 60 } };
    },
    async probe() {
      return { reachable: true, modelFound: true, imageInput: false, jsonOutput: true, detail: '' };
    },
  };
}

export const trialConfig = (opts: { signedIn?: boolean } = {}): RepoConfig =>
  RepoConfig.parse({
    version: 1,
    environments: {
      production: { origins: ['https://app.example.com'], discovery: [{ type: 'static', url: 'https://app.example.com' }] },
      preview: { origins: ['https://preview.example.com'], discovery: [{ type: 'static', url: 'https://preview.example.com' }] },
    },
    routes: { framework: 'none', discover: [], include: [{ path: '/', critical: true, ...(opts.signedIn ? { authProfile: 'tester' } : {}) }] },
    defaultViewports: ['desktop-1440', 'mobile-390'],
    cache: { productionTtlMinutes: 0 },
    // A preview profile, signed in by the host's resolver (here a stub with an empty session).
    ...(opts.signedIn
      ? {
          authProfiles: {
            tester: { mode: 'human_assisted', environment: 'preview', origins: ['https://preview.example.com'], counterpart: 'tester-prod' },
            'tester-prod': { mode: 'human_assisted', environment: 'production', origins: ['https://app.example.com'], readOnly: true },
          },
        }
      : {}),
  });

/** Runs the trial's review: production's commit unknown, the changed file placed on no route. */
export async function trialReview(opts: {
  body: string;
  linker?: ModelProvider | null;
  linkerFallback?: ModelProvider | null;
  denyLinkerBudget?: boolean;
  noModels?: boolean;
  /** The pull request comes from a fork (CLASS-020). */
  isFork?: boolean;
  /** Observation kinds the classifier calls confirmed regressions. */
  regressionKinds?: string[];
  /** The host serves comment images (GH-008). */
  commentImages?: boolean;
  /** The route is reviewed signed in, with a preview authentication profile. */
  signedIn?: boolean;
}) {
  const engine = await createLocalEngine({
    repository: 'acme/atlas',
    config: trialConfig({ signedIn: opts.signedIn ?? false }),
    ...(opts.signedIn ? { auth: { stateFor: async (i: { baseUrl: string }) => ({ origins: [i.baseUrl], storageState: { cookies: [], origins: [] } }) } } : {}),
    configVersion: 'test',
    browser: heroBrowser(),
    models: opts.noModels ? {} : { reasoning: trialReasoner(opts.body, opts.regressionKinds), linker: opts.linker ?? null, linkerFallback: opts.linkerFallback ?? null },
    clock: new ManualClock(),
    ids: new SequentialIds(),
    actor: 'local:test',
  });
  if (opts.commentImages) engine.deps.commentImages = true;
  if (opts.denyLinkerBudget) {
    const reserve = engine.deps.ledger.reserve.bind(engine.deps.ledger);
    // The review budget cannot cover a linker call (BUDGET-002): every other operation reserves as usual.
    engine.deps.ledger = {
      ...engine.deps.ledger,
      reserve: async (i) => (i.opId.includes(':intent_link:') ? { ok: false, scope: 'review:' + i.reviewId, remainingUsd: 0, requestedUsd: 0.0004 } : reserve(i)),
    };
  }
  const pr: PullRequestInfo = {
    repository: 'acme/atlas',
    number: 12,
    title: 'Hero beta note',
    body: opts.body,
    labels: [],
    author: 'dev-ada',
    baseRef: 'main',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    isFork: opts.isFork ?? false,
    isDraft: false,
    files: [
      {
        path: 'src/scroll.tsx',
        status: 'modified',
        additions: 3,
        deletions: 1,
        patch: "@@ -1,3 +1,5 @@\n-document.documentElement.style.scrollBehavior = 'auto';\n+document.documentElement.style.scrollBehavior = 'smooth';\n+export const smooth = true;",
      },
    ],
  };
  const outcome = await engine.review({
    pr,
    deployments: {
      // Production's commit is unknown: no buildIdPath is configured for it.
      production: { environment: 'production', url: 'https://app.example.com', provider: 'static', deploymentId: 'p', sha: null, source: 'test', readyAt: null },
      preview: { environment: 'preview', url: 'https://preview.example.com', provider: 'static', deploymentId: 'v', sha: 'b'.repeat(40), source: 'test', readyAt: null },
    },
    only: { categories: ['visual'] },
  });
  return { engine, outcome };
}

/** A linker whose provider is down: every call fails as unavailable. */
export function downLinker(): ModelProvider & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    provider: 'scripted',
    model: 'down-linker',
    requests,
    async complete(request: ModelRequest): Promise<never> {
      requests.push(request);
      throw new YomoraiError('model_unavailable', 'The linker provider did not answer.');
    },
    async probe() {
      return { reachable: false, modelFound: false, imageInput: false, jsonOutput: false, detail: 'down' };
    },
  };
}
