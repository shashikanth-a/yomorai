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
import { ManualClock, SequentialIds, quoteOrigin, type BrowserProvider, type ExecutionRequest, type ExecutionResult, type ModelProvider, type ModelRequest } from '@yomorai/core';
import { RepoConfig, YomoraiError, type Category, type ChangedFile, type DomNode, type DomSnapshot, type PullRequestInfo } from '@yomorai/schemas';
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
export function heroPage(environment: 'production' | 'preview', width: number, opts: { drift?: boolean; stray?: boolean } = {}): DomSnapshot {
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
    extra: { attrs: { class: 'features' }, styles: { 'margin-bottom': environment === 'preview' && (opts.drift ?? true) ? '96px' : '64px' } },
  });
  // An element the change adds elsewhere, hidden: no visual difference, but the DOM counts it (CLASS-021).
  if (environment === 'preview' && opts.stray)
    specs.push({ tag: 'div', path: '/html[1]/body[1]/div[1]', parent: 1, box: { x: 0, y: 0, width: 0, height: 0 }, extra: { visible: false, attrs: { class: 'build-id' } } });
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

export function heroBrowser(opts: { drift?: boolean; stray?: boolean } = {}): BrowserProvider & { executions: ExecutionRequest[] } {
  const executions: ExecutionRequest[] = [];
  return {
    name: 'scripted',
    executions,
    async execute(req: ExecutionRequest): Promise<ExecutionResult> {
      executions.push(req);
      const width = req.scenario.viewport.startsWith('mobile') ? 390 : 1440;
      const dom = heroPage(req.environment === 'preview' ? 'preview' : 'production', width, opts);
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

/** The smooth-scrolling item: grounded in the bodies that say "Also makes in-page scrolling smooth.", invented otherwise. */
export const INVENTED_STATEMENT = 'In-page scrolling becomes smooth.';

/**
 * The intent items the trial's model produced (I-1 is the title's, derived without a model): of the items below,
 * those whose quote the description really contains, as a faithful model returns them. `invent` keeps the
 * smooth-scrolling item even when the description says nothing about scrolling, as a model that invents one would
 * (INTENT-007: the record must not present it as the author's).
 */
export function intentReply(body: string, openQuestions: string[] = [], opts: { invent?: boolean } = {}): string {
  const first = body.split('\n')[0]!;
  const grounded = (quote: string) => quoteOrigin(quote, { title: '', body, files: [] }) === 'author';
  const items = (
    [
      {
        kind: 'intended_change',
        statement: INVENTED_STATEMENT,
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
    ] as const
  ).filter((item) => grounded(item.quote) || (opts.invent === true && item.statement === INVENTED_STATEMENT));
  return JSON.stringify({
    summary: items.some((i) => i.statement === INVENTED_STATEMENT) ? 'Adds a short beta note under the hero buttons and smooths in-page scrolling.' : 'Adds a short beta note under the hero buttons.',
    items,
    uncertainty: { level: 'medium', reasons: ['Application files changed but no route could be linked to them.'], openQuestions },
    speculativeRoutes: [],
  });
}

const textOf = (r: ModelRequest) =>
  r.messages
    .flatMap((m) => m.content)
    .map((c) => (c.type === 'text' ? c.text : ''))
    .join('\n');

/** The trial's reasoning model: the intent items above, and "unintended" for every difference it is shown. */
export function trialReasoner(body: string, regressionKinds: readonly string[] = [], openQuestions: string[] = [], opts: { invent?: boolean } = {}): ModelProvider & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    provider: 'scripted',
    model: 'scripted-reasoner',
    requests,
    async complete(request: ModelRequest) {
      requests.push(request);
      if (request.system.includes('state what this pull request intends'))
        return { text: intentReply(body, openQuestions, opts), model: 'scripted-reasoner', usage: { inputTokens: 400, outputTokens: 200 } };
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
/** The reasoning model with its classification calls refused by the provider (MODEL-016), when asked. */
function classifyRefused(model: ModelProvider, down: boolean): ModelProvider {
  if (!down) return model;
  return {
    ...model,
    complete: async (r) => {
      if (r.system.includes('state what this pull request intends')) return model.complete(r);
      throw new YomoraiError('provider_unavailable', 'Workers AI request failed: AiError (code 3040)', { retryable: true });
    },
  };
}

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
  /** The pull request's title, changed files and head file contents (default: the trial's). */
  title?: string;
  changed?: ChangedFile[];
  files?: Record<string, string>;
  /** Analysis categories to run (default: visual only). */
  categories?: Category[];
  /** Whether the features section's margin differs (production drift; default true). */
  drift?: boolean;
  /** Whether preview also adds a hidden element outside the hero (default false). */
  stray?: boolean;
  /** Open questions the intent model asks. */
  modelQuestions?: string[];
  /** The intent model also returns an item the description does not support (INTENT-007). */
  invent?: boolean;
  /** The reasoning model answers intent but its provider refuses every classification call (MODEL-016). */
  classifyDown?: boolean;
}) {
  const engine = await createLocalEngine({
    repository: 'acme/atlas',
    config: trialConfig({ signedIn: opts.signedIn ?? false }),
    ...(opts.signedIn ? { auth: { stateFor: async (i: { baseUrl: string }) => ({ origins: [i.baseUrl], storageState: { cookies: [], origins: [] } }) } } : {}),
    configVersion: 'test',
    browser: heroBrowser({ drift: opts.drift ?? true, stray: opts.stray ?? false }),
    models: opts.noModels
      ? {}
      : {
          reasoning: classifyRefused(trialReasoner(opts.body, opts.regressionKinds, opts.modelQuestions, { invent: opts.invent ?? false }), opts.classifyDown ?? false),
          linker: opts.linker ?? null,
          linkerFallback: opts.linkerFallback ?? null,
        },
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
    title: opts.title ?? 'Hero beta note',
    body: opts.body,
    labels: [],
    author: 'dev-ada',
    baseRef: 'main',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    isFork: opts.isFork ?? false,
    isDraft: false,
    files: opts.changed ?? [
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
    ...(opts.files ? { files: opts.files } : {}),
    only: { categories: opts.categories ?? ['visual'] },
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

/**
 * The live trial on the the trial site landing page (INTENT-010, INTENT-011, CLASS-021). The pull request adds the note
 * (`src/scroll.tsx`, which defines `HeroZoom`, and a `.hero-note` rule in `src/index.css`), and also changes
 * package.json's build script and adds `tools/build-id.mjs`, which the title and description do not mention.
 */
export const HERO_NOTE_TITLE = 'Say the beta is free under the hero buttons';
export const HERO_NOTE_BODY = [
  'Adds a short note under the hero\'s **Start mapping** and **How it works** buttons: "Free while in beta &middot; No credit card".',
  '',
  'The home page hero gains one small line of muted text below the buttons on desktop and mobile.',
].join('\n');
export const HERO_NOTE_CHANGED: ChangedFile[] = [
  {
    path: 'src/scroll.tsx',
    status: 'modified',
    additions: 1,
    deletions: 0,
    patch:
      '@@ -8,6 +8,7 @@ export function HeroZoom() {\n         <a href="#how">How it works</a>\n       </div>\n+      <p className="hero-note">Free while in beta &middot; No credit card</p>\n     </div>',
  },
  {
    path: 'src/index.css',
    status: 'modified',
    additions: 5,
    deletions: 0,
    patch: '@@ -40,3 +40,8 @@\n .hero-content {\n   display: flex;\n }\n+.hero-note {\n+  margin-top: 16px;\n+  font-size: 14px;\n+  color: var(--muted);\n+}',
  },
  {
    path: 'package.json',
    status: 'modified',
    additions: 1,
    deletions: 1,
    patch:
      '@@ -5,7 +5,7 @@\n   "type": "module",\n   "scripts": {\n     "dev": "vite",\n-    "build": "tsc -b && vite build",\n+    "build": "tsc -b && vite build && node tools/build-id.mjs",\n     "preview": "vite preview"\n   },',
  },
  {
    path: 'tools/build-id.mjs',
    status: 'added',
    additions: 4,
    deletions: 0,
    patch:
      "@@ -0,0 +1,4 @@\n+import { writeFileSync } from 'node:fs';\n+import { execSync } from 'node:child_process';\n+const sha = execSync('git rev-parse HEAD').toString().trim();\n+writeFileSync('dist/build-id.txt', sha);",
  },
];
export const HERO_NOTE_FILES: Record<string, string> = {
  'src/main.tsx': "import './index.css';\nimport { HeroZoom } from './scroll';\nexport const root = HeroZoom;\n",
  'src/scroll.tsx':
    'export function HeroZoom() {\n  return (\n    <section className="hero">\n      <div className="hero-content">\n        <div>\n          <a href="/map">Start mapping</a>\n          <a href="#how">How it works</a>\n        </div>\n        <p className="hero-note">Free while in beta &middot; No credit card</p>\n      </div>\n    </section>\n  );\n}\n',
  'src/index.css': '.hero-content {\n  display: flex;\n}\n.hero-note {\n  margin-top: 16px;\n  font-size: 14px;\n  color: var(--muted);\n}\n',
  'tools/build-id.mjs':
    "import { writeFileSync } from 'node:fs';\nimport { execSync } from 'node:child_process';\nconst sha = execSync('git rev-parse HEAD').toString().trim();\nwriteFileSync('dist/build-id.txt', sha);\n",
  'package.json': '{ "name": "atlas", "type": "module", "scripts": { "dev": "vite", "build": "tsc -b && vite build && node tools/build-id.mjs", "preview": "vite preview" } }',
};

/** The the trial site review: visual and DOM analyses, no production drift on the page. */
export function heroNoteReview(opts: { linker?: ModelProvider | null; noModels?: boolean; stray?: boolean; body?: string; invent?: boolean } = {}) {
  return trialReview({
    body: opts.body ?? HERO_NOTE_BODY,
    title: HERO_NOTE_TITLE,
    changed: HERO_NOTE_CHANGED,
    files: HERO_NOTE_FILES,
    categories: ['visual', 'dom'],
    drift: false,
    // The live trial's model asked both: one about Yomorai's own analysis, one only the author can answer.
    modelQuestions: [
      'Which routes render the changed modules?',
      'Is the build script change ("tsc -b && vite build && node tools/build-id.mjs") and the new tools/build-id.mjs file intended as part of this PR, or leftover tooling that should be reviewed separately?',
    ],
    ...(opts.linker !== undefined ? { linker: opts.linker } : {}),
    ...(opts.noModels ? { noModels: true } : {}),
    ...(opts.stray ? { stray: true } : {}),
    ...(opts.invent ? { invent: true } : {}),
  });
}
