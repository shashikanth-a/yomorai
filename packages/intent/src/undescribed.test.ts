import { describe, expect, it } from 'vitest';
import type { ChangedFile, IntentModelOutput, PullRequestInfo } from '@yomorai/schemas';
import { IntentRecord } from '@yomorai/schemas';
import type { ImpactAnalysis } from './impact.ts';
import { audienceOf, buildIntentRecord } from './intent.ts';
import { areaOf, packageJsonChange, undescribedChanges } from './undescribed.ts';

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

  it('[INTENT-010] a stylesheet is described through a described component changed with it, else through the class names its changed rules select', () => {
    // `.zz-strip` names nothing the author wrote; the hero component does.
    const css = changed('src/index.css', CSS_PATCH('zz-strip'));
    const withHero = undescribedChanges(pr({ files: [changed('src/scroll.tsx'), css] }), impact({ affectedComponents: [HERO] }));
    expect(withHero.changes).toEqual([]);
    // Without the component, the same stylesheet is undescribed.
    expect(undescribedChanges(pr({ files: [css] }), impact()).changes).toEqual([{ area: 'styles', summary: 'Styles: src/index.css changes.', files: ['src/index.css'] }]);
    // Its own class names (`.hero-note`: "note") cover it.
    expect(undescribedChanges(pr({ files: [changed('src/index.css', CSS_PATCH('hero-note'))] }), impact()).changes).toEqual([]);
    // A component the description does not name does not cover a stylesheet.
    const footer = { file: 'src/Footer.tsx', name: 'SiteFooter', impact: 'direct' as const, changeKind: 'modified' as const };
    const other = undescribedChanges(pr({ files: [changed('src/Footer.tsx'), css] }), impact({ affectedComponents: [footer] }));
    expect(other.changes.map((c) => [c.area, c.files])).toEqual([
      ['application', ['src/Footer.tsx']],
      ['styles', ['src/index.css']],
    ]);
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
});
