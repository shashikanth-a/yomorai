import { describe, expect, it } from 'vitest';
import type { ChangedFile, IntentModelOutput, PullRequestInfo } from '@yomorai/schemas';
import { IntentRecord } from '@yomorai/schemas';
import type { ImpactAnalysis } from './impact.ts';
import { audienceOf, buildIntentRecord } from './intent.ts';
import { buildImportGraph } from './source-graph.ts';
import { affirmedText, areaOf, changedSelectorNames, namesRoutePath, packageJsonChange, undescribedChanges } from './undescribed.ts';

const changed = (path: string, patch?: string, status: ChangedFile['status'] = 'modified'): ChangedFile => ({ path, status, additions: 1, deletions: 1, ...(patch === undefined ? {} : { patch }) });
const pr = (over: Partial<PullRequestInfo> = {}): PullRequestInfo => ({
  repository: 'acme/landing',
  number: 7,
  title: 'Say the beta is free under the hero buttons',
  body: "Adds a short note under the hero's Start mapping and How it works buttons.",
  labels: [],
  author: 'dev',
  baseRef: 'main',
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  isFork: false,
  isDraft: false,
  files: [],
  ...over,
});
const impact = (over: Partial<ImpactAnalysis> = {}): ImpactAnalysis => ({
  affectedComponents: [],
  affectedRoutes: [],
  dataDependencies: [],
  navigation: [],
  changedTokens: [],
  unresolvedDataModules: [],
  appFilesChanged: 0,
  ...over,
});

const SCRIPT_PATCH =
  '@@ -5,7 +5,7 @@\n   "type": "module",\n   "scripts": {\n     "dev": "vite",\n-    "build": "tsc -b && vite build",\n+    "build": "tsc -b && vite build && node tools/build-id.mjs",\n     "preview": "vite preview"\n   },';
const DEPENDENCY_PATCH = '@@ -12,6 +12,6 @@\n   "dependencies": {\n-    "react": "^18.3.1",\n+    "react": "^19.0.0",\n     "zod": "^3.24.0"\n   },';
const CSS_PATCH = (cls: string) => `@@ -40,3 +40,6 @@\n .hero-content {\n   display: flex;\n }\n+.${cls} {\n+  margin-top: 16px;\n+}`;
const HERO = { file: 'src/scroll.tsx', name: 'HeroZoom', impact: 'direct' as const, changeKind: 'modified' as const };

describe('undescribed changes', () => {
  it('[INTENT-010] the trial: the build script and the new tools file are undescribed; the hero component and its stylesheet are described', () => {
    const files = [changed('src/scroll.tsx'), changed('src/index.css', CSS_PATCH('hero-note')), changed('package.json', SCRIPT_PATCH), changed('tools/build-id.mjs', undefined, 'added')];
    const r = undescribedChanges(pr({ files }), impact({ affectedComponents: [HERO, { file: 'src/index.css', name: null, impact: 'direct', changeKind: 'modified' }] }));
    expect(r.changes).toEqual([
      { area: 'tooling', summary: 'Build tooling: the build script in package.json changes and tools/build-id.mjs is added.', files: ['package.json', 'tools/build-id.mjs'] },
    ]);
    expect(r.questions).toEqual(['Are the change to the build script in package.json and the new file tools/build-id.mjs meant to be part of this pull request?']);
  });

  it('[INTENT-010] a file the description names by its path is described, however generic the words of its name', () => {
    const css = changed('src/styles/base.css', '@@ -334,7 +334,7 @@ .site-footer {\n-  padding: var(--space-5) 0;\n+  padding: var(--space-6) 0;');
    const body = '- `src/styles/base.css`: footer vertical padding goes from 24px to 32px.';
    expect(undescribedChanges(pr({ title: 'Tidy spacing', body, files: [css] }), impact()).changes).toEqual([]);
    // Another file in the same folder, or the path as part of a longer one, is not named.
    expect(undescribedChanges(pr({ title: 'Tidy spacing', body: 'Changes src/styles/base.css.map only.', files: [css] }), impact()).changes).toHaveLength(1);
    expect(undescribedChanges(pr({ title: 'Tidy spacing', body: 'Changes lib/src/styles/base.css.', files: [css] }), impact()).changes).toHaveLength(1);
    expect(undescribedChanges(pr({ title: 'Tidy spacing', body: 'Changes src/styles/tokens.css.', files: [css] }), impact()).changes).toHaveLength(1);
  });

  it('[INTENT-010] a stylesheet is described through a described component that imports it or uses its classes, else through the class names its changed rules select', () => {
    // `.zz-strip` names nothing the author wrote; the hero component uses the class in its patch.
    const css = changed('src/index.css', CSS_PATCH('zz-strip'));
    const heroUsing = changed('src/scroll.tsx', '@@ -8,3 +8,4 @@ export function HeroZoom() {\n+      <p className="zz-strip">Free</p>');
    expect(undescribedChanges(pr({ files: [heroUsing, css] }), impact({ affectedComponents: [HERO] })).changes).toEqual([]);
    // The same component changed without using the class, and no import graph: the stylesheet is its own change.
    const withHero = undescribedChanges(pr({ files: [changed('src/scroll.tsx'), css] }), impact({ affectedComponents: [HERO] }));
    expect(withHero.changes).toEqual([{ area: 'styles', summary: 'Styles: src/index.css changes.', files: ['src/index.css'] }]);
    // Without the component, the stylesheet is undescribed.
    expect(undescribedChanges(pr({ files: [css] }), impact()).changes).toEqual([{ area: 'styles', summary: 'Styles: src/index.css changes.', files: ['src/index.css'] }]);
    // Its own class names (`.hero-note`: "note") cover it.
    expect(undescribedChanges(pr({ files: [changed('src/index.css', CSS_PATCH('hero-note'))] }), impact()).changes).toEqual([]);
    // A component the description does not name does not cover a stylesheet, even one that uses its class.
    const footer = { file: 'src/Footer.tsx', name: 'SiteFooter', impact: 'direct' as const, changeKind: 'modified' as const };
    const other = undescribedChanges(pr({ files: [changed('src/Footer.tsx', '@@\n+<div className="zz-strip" />'), css] }), impact({ affectedComponents: [footer] }));
    expect(other.changes.map((c) => [c.area, c.files])).toEqual([
      ['application', ['src/Footer.tsx']],
      ['styles', ['src/index.css']],
    ]);
  });

  it('[INTENT-010] a stylesheet unrelated to the described component stays undescribed; one the component imports is described', () => {
    const files = {
      'src/Pricing.tsx': 'import \'./zz-layout.css\';\nexport function Pricing() {\n  return <section className="plans">Plans</section>;\n}\n',
      'src/zz-layout.css': '.zz-grid {\n  display: grid;\n}\n',
      'src/styles/global.css': '.btn {\n  border-radius: 4px;\n}\n',
    };
    const graph = buildImportGraph(files);
    const pricing = { file: 'src/Pricing.tsx', name: 'Pricing', impact: 'direct' as const, changeKind: 'added' as const };
    const global = changed('src/styles/global.css', '@@ -1,3 +1,3 @@ .btn {\n-  border-radius: 2px;\n+  border-radius: 4px;');
    // `zz-layout.css` and `.zz-grid` name nothing the author wrote: only the import covers the stylesheet.
    const own = changed('src/zz-layout.css', '@@ -0,0 +1,3 @@\n+.zz-grid {\n+  display: grid;\n+}', 'added');
    const page = changed('src/Pricing.tsx', undefined, 'added');
    const r = undescribedChanges(pr({ title: 'Add Pricing page', body: 'Adds the pricing page with the three plans.', files: [page, own, global] }), impact({ affectedComponents: [pricing] }), graph);
    expect(r.changes).toEqual([{ area: 'styles', summary: 'Styles: src/styles/global.css changes.', files: ['src/styles/global.css'] }]);
    // A design token the page uses, changed in a stylesheet it does not import: the stylesheet follows the page.
    const tokenFiles = {
      ...files,
      'src/Pricing.tsx': 'export function Pricing() {\n  return <section style={{ color: "var(--zz-accent)" }}>Plans</section>;\n}\n',
      'src/zz-tokens.css': ':root {\n  --zz-accent: #0a0;\n}\n',
    };
    const tokens = changed('src/zz-tokens.css', '@@ -1,3 +1,3 @@ :root {\n-  --zz-accent: #00a;\n+  --zz-accent: #0a0;');
    const viaToken = undescribedChanges(
      pr({ title: 'Add Pricing page', body: 'Adds the pricing page with the three plans.', files: [page, tokens, global] }),
      impact({ affectedComponents: [pricing] }),
      buildImportGraph(tokenFiles),
    );
    expect(viaToken.changes.flatMap((c) => c.files)).toEqual(['src/styles/global.css']);
    // Without the import graph nothing ties the new stylesheet to the page.
    const alone = undescribedChanges(pr({ title: 'Add Pricing page', body: 'Adds the pricing page with the three plans.', files: [page, own, global] }), impact({ affectedComponents: [pricing] }));
    expect(alone.changes.flatMap((c) => c.files)).toEqual(['src/zz-layout.css', 'src/styles/global.css']);
  });

  it('[INTENT-010] a declaration-only change counts the selector of the rule around it, never colours, urls, numbers or file extensions', () => {
    expect(changedSelectorNames('@@ -334,7 +334,7 @@ .site-footer {\n-  padding: var(--space-5) 0;\n+  padding: var(--space-6) 0;')).toEqual(['site-footer']);
    // The rule opens on a context line of the hunk.
    expect(changedSelectorNames('@@ -10,4 +10,4 @@\n .pricing-banner,\n .pricing-strip {\n-  color: #fff;\n+  color: #abc;\n }')).toEqual(['pricing-banner', 'pricing-strip']);
    // Declarations name nothing themselves; a closed rule no longer encloses what follows.
    expect(changedSelectorNames('@@ -1,5 +1,5 @@\n .a {\n }\n-.b { background: url(img/logo.png) #fff; }\n+.b { background: url(img/logo.svg) #ace; width: 1.5em; }')).toEqual(['b']);
    expect(changedSelectorNames('@@ -1,2 +1,2 @@\n-a[href$=".pdf"]::after { content: "PDF"; }\n+a[href$=".pdf"]::after { content: "pdf"; }')).toEqual([]);
    expect(changedSelectorNames('@@ -1,1 +1,1 @@\n-.zz-tab[data-target=.zz-panel] { color: red; }\n+.zz-tab[data-target=.zz-panel] { color: blue; }')).toEqual(['zz-tab']);
    expect(changedSelectorNames('@@ -1,1 +1,1 @@\n-a.zz-link.zz-active > #zz-menu { color: red; }\n+a.zz-link.zz-active > #zz-menu { color: blue; }')).toEqual(['zz-link', 'zz-active', 'zz-menu']);
    expect(changedSelectorNames('@@ -5,2 +5,3 @@\n   background: url(img/sprite.zz-icon.png)\n+.zz-new {')).toEqual(['zz-new']);
    expect(changedSelectorNames('@@ -5,2 +5,3 @@\n   content: " .zz-quoted"\n+.zz-new {')).toEqual(['zz-new']);
    // A hunk that starts inside a rule it does not show: its declarations name nothing, even a last one without `;`.
    expect(changedSelectorNames('@@ -5,3 +5,4 @@\n   margin: 0;\n   color: #fade\n+.zz-new {')).toEqual(['zz-new']);
    expect(changedSelectorNames('@@ -5,2 +5,3 @@\n   color: #fff;\n+  outline: 0;\n }')).toEqual([]);
    // Inside an at-rule the rule's own selector encloses the declaration.
    expect(changedSelectorNames('@@ -1,4 +1,4 @@ @media (min-width: 40.5em) {\n   .promo-card {\n-    margin: 0;\n+    margin: 1px;')).toEqual(['promo-card']);
    // The selector names a stylesheet change: "pricing" in the description covers it.
    const css = changed('src/styles/base.css', '@@ -334,7 +334,7 @@ .pricing-banner {\n-  padding: var(--space-5) 0;\n+  padding: var(--space-6) 0;');
    expect(undescribedChanges(pr({ title: 'Tidy spacing', body: 'More room around the pricing banner.', files: [css] }), impact()).changes).toEqual([]);
    expect(undescribedChanges(pr({ title: 'Tidy spacing', body: 'More room around the hero.', files: [css] }), impact()).changes).toHaveLength(1);
  });

  it('[INTENT-010] common code words name no file; a file name with its extension or a component name of several words does', () => {
    const service = changed('src/api/userService.ts');
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'Shows the user avatar from the API data in the header.', files: [service] }), impact()).changes).toHaveLength(1);
    const footer = changed('src/Footer.tsx');
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'Moves the footer links.', files: [footer] }), impact()).changes).toHaveLength(1);
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'Moves the links in Footer.tsx.', files: [footer] }), impact()).changes).toEqual([]);
    // "UserCard": both words are common, the identifier is not.
    const card = changed('src/UserCard.tsx');
    const userCard = { file: 'src/UserCard.tsx', name: 'UserCard', impact: 'direct' as const, changeKind: 'modified' as const };
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'Fixes the user card spacing.', files: [card] }), impact({ affectedComponents: [userCard] })).changes).toHaveLength(1);
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'Fixes UserCard spacing.', files: [card] }), impact({ affectedComponents: [userCard] })).changes).toEqual([]);
  });

  it('[INTENT-010] a file reaching several routes is described by a route only when the author writes its path', () => {
    const nav = changed('src/Nav.tsx');
    const both = impact({
      affectedRoutes: [
        { path: '/about', impact: 'direct', justification: ['src/Nav.tsx'], source: 'filesystem' },
        { path: '/team', impact: 'direct', justification: ['src/Nav.tsx'], source: 'filesystem' },
      ],
    });
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'A question about the copy.', files: [nav] }), both).changes).toHaveLength(1);
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'Fixes the heading on /about.', files: [nav] }), both).changes).toEqual([]);
    // "/about" is not named by a longer path.
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'Fixes the heading on /about-us.', files: [nav] }), both).changes).toHaveLength(1);
    // One route: its last word is enough.
    const one = impact({ affectedRoutes: [both.affectedRoutes[0]!] });
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'A question about the copy.', files: [nav] }), one).changes).toEqual([]);
    expect(namesRoutePath('see /products/42 now', '/products/:id')).toBe(true);
    expect(namesRoutePath('see /products now', '/products/:id')).toBe(false);
    expect(namesRoutePath('see / now', '/')).toBe(false);
  });

  it('[INTENT-010] what the author says the change does not touch names nothing', () => {
    const footer = changed('src/SiteFooter.tsx');
    expect(undescribedChanges(pr({ title: 'Tweak', body: "Moves the hero links. It doesn't touch the site footer.", files: [footer] }), impact()).changes).toHaveLength(1);
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'Moves the hero links, not the site footer.', files: [footer] }), impact()).changes).toHaveLength(1);
    expect(undescribedChanges(pr({ title: 'Tweak', body: "Doesn't touch the hero but moves the site footer.", files: [footer] }), impact()).changes).toEqual([]);
    const about = changed('src/routes/About.tsx');
    const reaches = impact({ affectedRoutes: [{ path: '/about', impact: 'direct', justification: ['src/routes/About.tsx'], source: 'filesystem' }] });
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'This is not about the company page.', files: [about] }), reaches).changes).toHaveLength(1);
    // A negation the author quotes (UI copy) is not the author's own.
    expect(affirmedText('Adds "No credit card" under the site footer.')).toContain('site footer');
    expect(affirmedText("Doesn't touch the footer. Moves the header.")).not.toContain('footer');
  });

  it('[INTENT-010] a route reaches a file through a justification entry equal to its path, not one that starts with it', () => {
    const a = changed('src/a.ts');
    const reaches = impact({ affectedRoutes: [{ path: '/checkout', impact: 'direct', justification: ['src/pages/checkout.tsx', 'src/a.tsx'], source: 'filesystem' }] });
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'Fixes checkout totals.', files: [a] }), reaches).changes).toHaveLength(1);
    const exact = impact({ affectedRoutes: [{ path: '/checkout', impact: 'direct', justification: ['src/pages/checkout.tsx', 'src/a.ts'], source: 'filesystem' }] });
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'Fixes checkout totals.', files: [a] }), exact).changes).toEqual([]);
  });

  it('[INTENT-010] an application file is described by its file name, its component or a route it reaches that the author names', () => {
    const scroll = changed('src/scroll.tsx');
    const body = 'Also makes in-page scrolling smooth.';
    expect(undescribedChanges(pr({ title: 'Tweak', body, files: [scroll] }), impact()).changes).toEqual([]);
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'Something else entirely.', files: [scroll] }), impact()).changes).toHaveLength(1);
    const pricing = changed('src/routes/Plans.tsx');
    const reaches = impact({ affectedRoutes: [{ path: '/pricing', impact: 'direct', justification: ['src/routes/Plans.tsx'], source: 'filesystem' }] });
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'Updates the pricing page copy.', files: [pricing] }), reaches).changes).toEqual([]);
    expect(undescribedChanges(pr({ title: 'Tweak', body: 'Updates the home page copy.', files: [pricing] }), reaches).changes).toHaveLength(1);
  });

  it('[INTENT-010] areas: dependencies, configuration and tooling; documentation and tests are never listed', () => {
    expect(packageJsonChange(DEPENDENCY_PATCH)).toMatchObject({ dependencies: ['react'], scripts: [], other: [] });
    expect(packageJsonChange(SCRIPT_PATCH)).toMatchObject({ scripts: ['build'], dependencies: [] });
    expect(areaOf('package.json', packageJsonChange(DEPENDENCY_PATCH))).toBe('dependencies');
    expect(areaOf('pnpm-lock.yaml', null)).toBe('dependencies');
    expect(areaOf('vite.config.ts', null)).toBe('tooling');
    expect(areaOf('.github/workflows/ci.yml', null)).toBe('tooling');
    expect(areaOf('wrangler.toml', null)).toBe('configuration');
    expect(areaOf('package.json', null)).toBe('configuration');
    expect(areaOf('public/og-image.png', null)).toBe('application');
    expect(areaOf('README.md', null)).toBeNull();
    expect(areaOf('src/scroll.test.tsx', null)).toBeNull();
    const r = undescribedChanges(pr({ files: [changed('package.json', DEPENDENCY_PATCH), changed('README.md'), changed('src/a.test.ts')] }), impact());
    expect(r.changes).toEqual([{ area: 'dependencies', summary: 'Dependencies: react change in package.json.', files: ['package.json'] }]);
    // The author naming the dependency describes it.
    expect(undescribedChanges(pr({ body: 'Upgrades React to 19.', files: [changed('package.json', DEPENDENCY_PATCH)] }), impact()).changes).toEqual([]);
  });

  it('[INTENT-010] a file a changed script runs belongs to that tooling change wherever it lives', () => {
    const patch = SCRIPT_PATCH.replace(/tools\/build-id\.mjs/g, 'src/stamp.mjs');
    const r = undescribedChanges(pr({ files: [changed('package.json', patch), changed('src/stamp.mjs', undefined, 'added')] }), impact());
    expect(r.changes).toEqual([{ area: 'tooling', summary: 'Build tooling: the build script in package.json changes and src/stamp.mjs is added.', files: ['package.json', 'src/stamp.mjs'] }]);
  });

  it('[INTENT-010] on the intent record; model items cannot describe a change the author did not', () => {
    const files = [changed('src/scroll.tsx'), changed('package.json', SCRIPT_PATCH), changed('tools/build-id.mjs', undefined, 'added')];
    // The model writes an item about the build script, with a "quote" that is not the author's.
    const model: IntentModelOutput = {
      summary: 'Adds a note and a build id.',
      items: [
        { kind: 'intended_change', statement: 'Writes a build id during the build', basis: 'description', quote: 'node tools/build-id.mjs', routes: [], components: ['build-id'], categories: [] },
      ],
      uncertainty: { level: 'low', reasons: [], openQuestions: [] },
      speculativeRoutes: [],
    };
    const record = buildIntentRecord({ pr: pr({ files }), impact: impact({ affectedComponents: [HERO] }), routes: [], modelOutput: model, model: { model: 'm', promptVersion: 'v' } });
    expect(IntentRecord.parse(record)).toEqual(record);
    expect(record.undescribedChanges?.map((c) => c.files)).toEqual([['package.json', 'tools/build-id.mjs']]);
  });
});

describe('uncertainty diagnostics', () => {
  it('[INTENT-011] every reason and question is a sentence with its audience; the record lists them in the order of reasons and open questions', () => {
    const files = [changed('src/scroll.tsx'), changed('package.json', SCRIPT_PATCH), changed('tools/build-id.mjs', undefined, 'added')];
    const record = buildIntentRecord({
      pr: pr({ files }),
      impact: impact({ affectedComponents: [HERO], appFilesChanged: 2, unresolvedDataModules: ['src/api.ts'] }),
      routes: [],
      modelOutput: null,
      model: null,
    });
    const d = record.uncertainty.diagnostics!;
    expect(d.filter((x) => x.kind === 'reason').map((x) => x.text)).toEqual(record.uncertainty.reasons);
    expect(d.filter((x) => x.kind === 'question').map((x) => x.text)).toEqual(record.uncertainty.openQuestions);
    for (const x of d) {
      expect(x.text, x.text).toMatch(/^[A-Z].*[.?]$/);
      expect(x.text.endsWith('?'), x.text).toBe(x.kind === 'question');
    }
    expect(d.filter((x) => x.audience === 'internal').map((x) => x.text)).toEqual([
      'No model-inferred intent is available; only deterministic analysis was used.',
      'Yomorai could not trace the changed application files to any page, so it cannot tell which pages they change.',
      'Request targets are built at run time and could not be resolved in: src/api.ts.',
      'Which pages render the changed modules?',
      'Which endpoints do the changed modules request at run time?',
    ]);
    expect(d.filter((x) => x.audience === 'author').map((x) => x.text)).toEqual([
      'Are the change to the build script in package.json and the new file tools/build-id.mjs meant to be part of this pull request?',
    ]);
  });

  it("[INTENT-011] a model's reasons and questions about Yomorai's own analysis are internal; questions about the change are for the author", () => {
    expect(audienceOf('Which routes render the changed modules?')).toBe('internal');
    expect(audienceOf('Routes reached by the changed files is empty, so the route list is inferred.')).toBe('internal');
    expect(audienceOf('Application files changed but no route could be linked to them.')).toBe('internal');
    expect(audienceOf('Is the build script change and the new tools/build-id.mjs file intended as part of this PR?')).toBe('author');
    expect(audienceOf('Should the note also appear on the pricing page?')).toBe('author');
    expect(audienceOf('Is the empty state shown when the cart is empty?')).toBe('author');
  });

  it('[INTENT-011] a model sentence about the analysis that names a subject of the pull request is for the author', () => {
    // A route, a user-facing flow, a behaviour of the change: the author can answer these.
    expect(audienceOf('No route for /login enforces auth.')).toBe('author');
    expect(audienceOf('Affected routes may include the checkout flow, which the description does not mention.')).toBe('author');
    expect(audienceOf('The change removes deterministic rate limiting from the sign-up form.')).toBe('author');
    expect(audienceOf('The import graph could not be resolved for src/api/client.ts.')).toBe('author');
    // A route or identifier made of the analysis's own words is still a subject of the pull request.
    expect(audienceOf('No route could be linked to /pages/list.')).toBe('author');
    expect(audienceOf('The changed modules render the routeList component.')).toBe('author');
    // About the analysis alone: internal.
    expect(audienceOf('Which routes render the changed modules?')).toBe('internal');
    expect(audienceOf('The import graph could not be resolved, so the affected routes are speculative.')).toBe('internal');
    expect(audienceOf('affectedRoutes is empty.')).toBe('internal');
  });

  it("[INTENT-011] a question about Yomorai's mapping of routes to components or files is internal even when it names them", () => {
    // Which route renders a component is Yomorai's route map to work out, not a decision for the author.
    expect(audienceOf('Which known route renders the Hero component containing hero__badge (likely "/")?')).toBe('internal');
    expect(audienceOf('Which page renders src/components/Hero.tsx?')).toBe('internal');
    expect(audienceOf('What route is the Pricing component mounted on?')).toBe('internal');
    expect(audienceOf('Which routes render the changed HeroZoom component?')).toBe('internal');
    expect(audienceOf('It is unclear which pages import src/lib/format.ts.')).toBe('internal');
    expect(audienceOf('On which page is src/widgets/Banner.tsx rendered?')).toBe('internal');
    expect(audienceOf('Which page does the Pricing component appear on?')).toBe('internal');
    expect(audienceOf('Which routes include src/lib/format.ts?')).toBe('internal');
    expect(audienceOf('Which route renders Checkout?')).toBe('internal');
    expect(audienceOf('Which page renders the hero-banner?')).toBe('internal');
    // About the product's behaviour, or about what the author wants: for the author.
    expect(audienceOf('No route for /login enforces auth.')).toBe('author');
    expect(audienceOf("Affected routes may include the checkout flow, which the description doesn't mention.")).toBe('author');
    expect(audienceOf('The change removes deterministic rate limiting.')).toBe('author');
    expect(audienceOf('Does it affect deployment behavior beyond writing the build id?')).toBe('author');
    expect(audienceOf('Which page should show the new Banner component?')).toBe('author');
    expect(audienceOf('Which routes are meant to render the Hero component?')).toBe('author');
  });

  it("[INTENT-011] a sentence that mixes Yomorai's mapping with a concern about the product is for the author", () => {
    expect(audienceOf('Which route renders the checkout form, and does it still validate the card number?')).toBe('author');
    expect(audienceOf('Which page renders the Banner component if the user is signed out?')).toBe('author');
    expect(audienceOf('Which page renders the Banner if signed out?')).toBe('author');
    expect(audienceOf('Which route renders the checkout form, given the card field moved?')).toBe('author');
    expect(audienceOf('Which page is broken when the cart uses coupons?')).toBe('author');
    expect(audienceOf('Which routes render the Hero component? Does the new copy fit on small screens?')).toBe('author');
    expect(audienceOf('Since validation moved to the server, which route renders the form?')).toBe('author');
  });

  it('[INTENT-011] a mapping question whose subject is not a short code-like name, or that says more, is for the author', () => {
    // A security, performance or behaviour concern phrased as "which route renders ..." is the author's to answer.
    for (const question of [
      'Which route renders the login form without authentication?',
      'Which page renders the admin panel that leaks the API key?',
      'Which page does the payment form that skips csrf validation render?',
      'Which routes reach the payment API without auth?',
      'Which page loads slowly?',
      'Which route renders the checkout form given the card field moved?',
      'Which page renders the Banner for signed-out users?',
      // A plain noun phrase is not a component, module or file name.
      'Which route renders the login form?',
      'Which page renders the admin panel?',
      // More than three words in the subject.
      'Which page renders the new Hero Pricing Banner component?',
      'Which page renders the new shared Hero Banner?',
      // Only structural verbs: reaching or loading a route is behaviour.
      'Which routes are reached by src/lib/format.ts?',
      'Which page loads src/lib/format.ts?',
      // A guess that is not a route.
      'Which page renders the Hero component (likely broken for guests)?',
    ]) {
      expect([question, audienceOf(question)]).toEqual([question, 'author']);
    }
  });

  it('[INTENT-011] appending any clause to an internal mapping question makes it a question for the author', () => {
    const internal = [
      'Which known route renders the Hero component containing hero__badge (likely "/")?',
      'Which page renders src/components/Hero.tsx?',
      'What route is the Pricing component mounted on?',
      'Which route renders Checkout?',
      'Which routes render the changed HeroZoom component?',
      'It is unclear which pages import src/lib/format.ts.',
      'On which page is src/widgets/Banner.tsx rendered?',
      'Which page does the Pricing component appear on?',
    ];
    const clauses = [
      'that',
      'which',
      'who',
      'with',
      'without',
      'for',
      'to',
      'given',
      'while',
      'unless',
      'until',
      'except',
      'once',
      'after',
      'before',
      'when',
      'if',
      'because',
      'and',
      'or',
      'but',
      'so',
      'although',
      'where',
    ];
    const phrases = ['signed-out users', 'the cart is empty', 'auth', 'BetaFlag'];
    for (const base of internal) {
      expect([base, audienceOf(base)]).toEqual([base, 'internal']);
      const stem = base.replace(/[?.]$/, '');
      const unguessed = stem.replace(/\s*\([^()]*\)$/, '');
      for (const clause of clauses) {
        for (const phrase of phrases) {
          for (const variant of [`${stem} ${clause} ${phrase}?`, `${unguessed} ${clause} ${phrase}?`, `${stem}, ${clause} ${phrase}?`]) {
            expect([variant, audienceOf(variant)]).toEqual([variant, 'author']);
          }
        }
      }
      // A trailing adverb or adjective about behaviour is a clause too.
      for (const word of ['slowly', 'incorrectly', 'twice', 'broken', 'insecurely']) {
        const variant = `${unguessed} ${word}?`;
        expect([variant, audienceOf(variant)]).toEqual([variant, 'author']);
      }
    }
  });

  it('[INTENT-011] a phrasing the mapping rule does not know defaults to the author', () => {
    expect(audienceOf('Where does the Hero component show up?')).toBe('author');
    expect(audienceOf('Is the Pricing component on the home page?')).toBe('author');
    expect(audienceOf('Which route is slower after this change?')).toBe('author');
    expect(audienceOf('Please confirm the landing page still renders the Hero component.')).toBe('author');
  });

  it('[INTENT-011] a mapping question that only adds why Yomorai asks is still internal; any other clause keeps it for the author', () => {
    expect(audienceOf('Which known route renders the HeroContent component, given the computed route list is empty?')).toBe('internal');
    expect(audienceOf('Which route renders Checkout, since the import graph is incomplete?')).toBe('internal');
    expect(audienceOf('Which route renders Checkout, given the card field moved?')).toBe('author');
    expect(audienceOf('Which route renders Checkout, given the computed route list is empty and the form leaks the key?')).toBe('author');
  });
});
