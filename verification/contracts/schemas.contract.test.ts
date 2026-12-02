import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AuditRecord,
  AxTree,
  ClassificationModelOutput,
  DomSnapshot,
  EvidenceItem,
  EvidenceMetadata,
  Finding,
  IntentRecord,
  Observation,
  PerfMeasurement,
  RepoConfig,
  Review,
  ReviewReport,
  Scenario,
  ScenarioStep,
  TestCandidate,
  UsageEvent,
  VisualModelOutput,
  parseRepoConfig,
  BUILTIN_VIEWPORTS,
  concreteOrigins,
  hostedConfigIssues,
  originMatches,
  SHARED_HOSTING_SUFFIXES,
  sharedPatternHost,
  TrustPolicy,
} from '@yomorai/schemas';
import { HASH_1, SHA_A, SHA_B, sampleConfig, sampleMetadata, sampleObservation, sampleTarget } from '../../packages/schemas/src/testing.ts';

const T = '2026-11-30T10:00:00.000Z';

const scenario = {
  id: 'sc-1',
  name: 'Open filters',
  route: '/products',
  viewport: 'desktop-1440',
  authProfile: null,
  sources: ['changed_route'],
  impact: 'direct',
  priority: 100,
  requires: [],
  steps: [
    { action: 'navigate', path: '/products' },
    { action: 'click', target: { role: 'button', name: 'Open filters' } },
  ],
};
const finding = {
  id: 'F-001',
  category: 'visual',
  classification: 'unintended_change',
  severity: 'medium',
  confidence: 0.8,
  route: '/checkout',
  viewport: 'desktop-1440',
  component: 'unknown',
  intentRef: 'none',
  productionEvidence: ['ev-prod-1'],
  previewEvidence: ['ev-prev-1'],
  observation: sampleObservation(),
  assessment: null,
  explanation: 'Button moved',
  recommendedAction: 'Check spacing',
  evidenceCompleteness: 1,
  gate: { proposed: null, proposedSeverity: null, decided: 'unintended_change', decidedSeverity: 'medium', rules: ['no_proposal'] },
};
const intent = {
  summary: 'Round the primary button',
  items: [{ id: 'I-1', kind: 'expected_visual_change', statement: 'Primary buttons become rounded', basis: 'title' }],
  affectedRoutes: [{ path: '/checkout', impact: 'direct', justification: ['src/Button.tsx → src/routes/checkout.tsx'], source: 'filesystem' }],
  affectedComponents: [{ file: 'src/Button.tsx', name: 'Button', impact: 'direct', changeKind: 'modified' }],
  dataDependencies: 'undiscoverable',
  uncertainty: { level: 'low', reasons: [] },
  inferredBy: { model: null, promptVersion: null },
};
const stage = { stage: 'compare', status: 'pending', attempts: 0, startedAt: null, endedAt: null, errorCode: null, message: null };
const review = {
  id: 'rev-1',
  target: sampleTarget(),
  state: 'pending_approval',
  trigger: 'pull_request',
  createdAt: T,
  updatedAt: T,
  stages: [stage],
  approval: null,
  configVersion: 'v1',
  traceId: 'trace-1',
};

/** One valid value and one invalid variation per boundary schema. */
const cases: { name: string; schema: z.ZodType; valid: unknown; invalid: unknown; ids: string }[] = [
  { name: 'RepoConfig', schema: RepoConfig, valid: sampleConfig(), invalid: { ...sampleConfig(), version: 2 }, ids: 'DASH-002' },
  { name: 'ScenarioStep', schema: ScenarioStep, valid: { action: 'click', target: { testId: 'buy' } }, invalid: { action: 'evaluate', script: 'alert(1)' }, ids: 'SCEN-001' },
  { name: 'Scenario', schema: Scenario, valid: scenario, invalid: { ...scenario, steps: [] }, ids: 'SCEN-001' },
  { name: 'EvidenceMetadata', schema: EvidenceMetadata, valid: sampleMetadata(), invalid: { ...sampleMetadata(), deploymentId: '' }, ids: 'BROWSER-005' },
  {
    name: 'EvidenceItem',
    schema: EvidenceItem,
    valid: { id: 'ev-1', reviewId: 'rev-1', kind: 'screenshot', sha256: HASH_1, bytes: 10, contentType: 'image/png', metadata: sampleMetadata() },
    invalid: { id: 'ev-1', reviewId: 'rev-1', kind: 'screenshot', sha256: 'nope', bytes: 10, contentType: 'image/png', metadata: sampleMetadata() },
    ids: 'BROWSER-005',
  },
  {
    name: 'DomSnapshot',
    schema: DomSnapshot,
    valid: { url: 'https://x.test/', title: 't', viewport: { width: 1, height: 1 }, document: { width: 1, height: 1 }, nodes: [] },
    invalid: { url: 'https://x.test/' },
    ids: 'BROWSER-004',
  },
  { name: 'AxTree', schema: AxTree, valid: { nodes: [{ id: '1', parent: null, role: 'button', name: 'Close dialog' }] }, invalid: { nodes: [{ id: '1', role: 'button' }] }, ids: 'BROWSER-004' },
  {
    name: 'PerfMeasurement',
    schema: PerfMeasurement,
    valid: {
      provider: 'local',
      lighthouseVersion: '13',
      settingsKey: 'k',
      formFactor: 'desktop',
      runs: [{ index: 0, ok: true, metrics: { lcp: 1200, cls: 0.01, inp: null, fcp: 800, tbt: 30, speedIndex: 900, transferBytes: 1, requestCount: 1, jsBytes: 1, imageBytes: 1 } }],
    },
    invalid: { provider: 'local', lighthouseVersion: '13', settingsKey: 'k', formFactor: 'tablet', runs: [] },
    ids: 'PERF-001',
  },
  { name: 'IntentRecord', schema: IntentRecord, valid: intent, invalid: { ...intent, uncertainty: undefined }, ids: 'INTENT-001' },
  { name: 'Observation', schema: Observation, valid: sampleObservation(), invalid: sampleObservation({ kind: 'Not A Kind' }), ids: 'CLASS-001' },
  { name: 'Finding', schema: Finding, valid: finding, invalid: { ...finding, previewEvidence: [] }, ids: 'CLASS-001' },
  { name: 'Finding (classification vocabulary)', schema: Finding, valid: finding, invalid: { ...finding, classification: 'probably_fine' }, ids: 'CLASS-002' },
  {
    name: 'VisualModelOutput',
    schema: VisualModelOutput,
    valid: { descriptions: [{ observationId: 'obs-1', description: 'moved', location: 'footer', component: null, severityEstimate: 'low', confidence: 0.5, evidenceRefs: ['ev-1'] }] },
    invalid: {
      descriptions: [
        { observationId: 'obs-1', description: 'moved', location: 'footer', component: null, severityEstimate: 'low', confidence: 0.5, evidenceRefs: ['ev-1'], verdict: 'this is a regression' },
      ],
    },
    ids: 'VISUAL-004',
  },
  {
    name: 'ClassificationModelOutput',
    schema: ClassificationModelOutput,
    valid: {
      proposals: [{ observationId: 'obs-1', classification: 'inconclusive', severity: 'low', confidence: 0.4, intentRef: null, explanation: 'unclear', recommendedAction: 'look', evidenceRefs: [] }],
    },
    invalid: { proposals: [{ observationId: 'obs-1', classification: 'probably_fine' }] },
    ids: 'CLASS-002, MODEL-003',
  },
  { name: 'Review', schema: Review, valid: review, invalid: { ...review, state: 'paused' }, ids: 'LIFE-002' },
  { name: 'Review target', schema: Review, valid: review, invalid: { ...review, target: sampleTarget({ headSha: 'abc1234' }) }, ids: 'LIFE-001' },
  {
    name: 'ReviewReport',
    schema: ReviewReport,
    valid: {
      reviewId: 'rev-1',
      target: sampleTarget(),
      generatedAt: T,
      deployments: [{ environment: 'preview', url: 'https://preview.example.com', provider: 'github', deploymentId: '1', sha: SHA_B, source: 'github-deployment' }],
      baseline: 'unknown',
      intent: null,
      scenarios: [],
      findings: [],
      evidenceGaps: [],
      performance: [],
      categories: { visual: { status: 'completed' } },
      partial: false,
      conclusion: 'success',
      costUsd: null,
    },
    invalid: { reviewId: 'rev-1', conclusion: 'passed' },
    ids: 'GH-002',
  },
  {
    name: 'TestCandidate',
    schema: TestCandidate,
    valid: {
      id: 'tc-1',
      reviewId: 'rev-1',
      scenarioId: 'sc-1',
      name: 'opens filters',
      route: '/products',
      preconditions: { viewport: 'desktop-1440', authProfile: null, seedSets: [] },
      steps: scenario.steps,
      expectedOutcome: 'dialog opens',
      preservedBehaviour: 'filters dialog opens',
      evidenceRefs: ['ev-1'],
      code: 'test()',
      selfCheck: { status: 'passed' },
      state: 'proposed',
    },
    invalid: { id: 'tc-1', state: 'merged' },
    ids: 'TESTGEN-002',
  },
  {
    name: 'UsageEvent',
    schema: UsageEvent,
    valid: { id: 'u-1', reviewId: 'rev-1', meter: 'browser_seconds', subject: 'browser-run', quantity: 60, unitPriceUsd: 0.000025, priceTableDate: '2026-11-30', costUsd: 0.0015, at: T },
    invalid: { id: 'u-1', reviewId: 'rev-1', meter: 'browser_seconds', subject: 'x', quantity: -1, unitPriceUsd: 0, priceTableDate: 'x', costUsd: 0, at: T },
    ids: 'BUDGET-001',
  },
  {
    name: 'AuditRecord',
    schema: AuditRecord,
    valid: {
      seq: 1,
      timestamp: T,
      actor: { type: 'user', id: 'octocat' },
      action: 'approval_denied',
      target: { repository: 'acme/shop', prNumber: 7, sha: SHA_A },
      outcome: 'denied',
      reason: 'insufficient_permission',
      prevHash: '',
      hash: HASH_1,
    },
    invalid: { seq: 1, timestamp: T, actor: { type: 'user', id: 'octocat' }, action: 'made_coffee', target: {}, outcome: 'denied', reason: '', prevHash: '', hash: '' },
    ids: 'AUDIT-002',
  },
];

describe('boundary schemas', () => {
  for (const c of cases) {
    it(`[${c.ids}] ${c.name}: a valid value round-trips through parse and JSON`, () => {
      const parsed = c.schema.parse(c.valid);
      expect(c.schema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    });
    it(`[${c.ids}] ${c.name}: an invalid value is rejected`, () => {
      expect(c.schema.safeParse(c.invalid).success).toBe(false);
    });
  }

  it('exports JSON Schema for public schemas', () => {
    for (const s of [RepoConfig, Finding, ReviewReport, TestCandidate]) {
      const json = z.toJSONSchema(s, { io: 'input', unrepresentable: 'any' }) as { type?: string };
      expect(json.type).toBe('object');
    }
  });
});

describe('configuration validation', () => {
  const issues = (cfg: unknown) => {
    const r = parseRepoConfig(cfg);
    return r.ok ? [] : r.issues.map((i) => `${i.path}: ${i.message}`);
  };

  it('accepts the minimal configuration and fills defaults', () => {
    const r = parseRepoConfig(sampleConfig());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.config.trust.allowSelfApproval).toBe(false);
      expect(r.config.defaultViewports).toEqual(['desktop-1440', 'mobile-390']);
      expect(r.config.retention.auditDays).toBeGreaterThanOrEqual(90);
    }
  });

  it('[BROWSER-002] ships the three documented viewport profiles', () => {
    expect(BUILTIN_VIEWPORTS['desktop-1440']).toMatchObject({ width: 1440, height: 900, deviceScaleFactor: 1 });
    expect(BUILTIN_VIEWPORTS['laptop-1280']).toMatchObject({ width: 1280, height: 800, deviceScaleFactor: 1 });
    expect(BUILTIN_VIEWPORTS['mobile-390']).toMatchObject({ width: 390, height: 844, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    expect(BUILTIN_VIEWPORTS['mobile-390']!.userAgent).toContain('Mobile');
    expect(issues(sampleConfig({ viewports: { wide: { width: 1920, height: 1080 } }, defaultViewports: ['wide'] }))).toEqual([]);
    expect(issues(sampleConfig({ defaultViewports: ['tablet-9000'] }))[0]).toContain('unknown viewport profile');
  });

  it('[AUTH-005] refuses a production profile that is not declared read-only', () => {
    const profile = {
      mode: 'authenticated' as const,
      environment: 'production' as const,
      origins: ['https://app.example.com'],
      login: { path: '/login', steps: [{ action: 'click' as const, target: { role: 'button', name: 'Sign in' } }], success: '#account' },
    };
    expect(issues(sampleConfig({ authProfiles: { viewer: profile } }))).toEqual(['authProfiles.viewer.readOnly: production authentication profiles must declare readOnly: true']);
    expect(issues(sampleConfig({ authProfiles: { viewer: { ...profile, readOnly: true } } }))).toEqual([]);
  });

  it('[AUTH-006] refuses a profile origin outside the environment allowlist', () => {
    const profile = { mode: 'human_assisted' as const, environment: 'preview' as const, origins: ['https://evil.example.net'] };
    expect(issues(sampleConfig({ authProfiles: { sso: profile } }))[0]).toContain('is not in the preview allowlist');
  });

  it('[DASH-002, DEPLOY-006] rejects an allowlist entry that is not a valid HTTPS origin', () => {
    const cfg = sampleConfig();
    cfg.environments.production.origins = ['http://app.example.com'];
    expect(issues(cfg).some((i) => i.startsWith('environments.production.origins.0'))).toBe(true);
    cfg.environments.production.origins = ['https://app.example.com/path'];
    expect(issues(cfg).some((i) => i.startsWith('environments.production.origins.0'))).toBe(true);
  });

  it('[DEPLOY-006] rejects a configured URL outside the allowlist', () => {
    const cfg = sampleConfig();
    cfg.environments.production.discovery = [{ type: 'static', url: 'https://other.example.org' }];
    expect(issues(cfg)[0]).toContain('outside the production origin allowlist');
  });

  it('[DEPLOY-007] accepts a preview origin pattern of one wildcard label over a host of at least two labels', () => {
    const cfg = sampleConfig();
    cfg.environments.preview.origins = ['https://*.shop.pages.dev', 'https://preview.example.com'];
    expect(issues(cfg)).toEqual([]);
    for (const bad of [
      'https://*.dev',
      'https://*',
      'https://*.*.pages.dev',
      'https://a*.shop.pages.dev',
      'http://*.shop.pages.dev',
      'https://*.shop.pages.dev:8443',
      'https://*.shop.pages.dev/',
      'https://*.Shop.pages.dev',
      'https://**.shop.pages.dev',
    ]) {
      cfg.environments.preview.origins = [bad];
      expect(
        issues(cfg).some((i) => i.startsWith('environments.preview.origins.0')),
        bad,
      ).toBe(true);
    }
  });

  it('[DEPLOY-007] rejects a pattern on a shared hosting domain, naming the field and the project subdomain to use', () => {
    // Pages projects and Workers accounts own the one label below the shared domain.
    for (const suffix of ['pages.dev', 'workers.dev']) {
      expect(SHARED_HOSTING_SUFFIXES, suffix).toContain(suffix);
      const cfg = sampleConfig();
      cfg.environments.preview.origins = ['https://preview.example.com', 'https://*.' + suffix];
      expect(issues(cfg), suffix).toEqual([
        `environments.preview.origins.1: the pattern https://*.${suffix} is too broad: ${suffix} is a shared hosting domain: anyone can publish a site under it. Use your project's own subdomain, https://*.<project>.${suffix}`,
      ]);
      // Matching refuses it too, so a list that skipped validation cannot admit another customer's site.
      expect(originMatches('https://evil.' + suffix, 'https://*.' + suffix), suffix).toBe(false);
      cfg.environments.preview.origins = ['https://*.shop.' + suffix];
      expect(issues(cfg), suffix).toEqual([]);
      expect(originMatches('https://3f2a1b9c.shop.' + suffix, 'https://*.shop.' + suffix)).toBe(true);
    }
  });

  it('[DEPLOY-007] refuses a pattern on a shared hosting domain or on any name under it, where other customers publish too', () => {
    for (const suffix of [
      'vercel.app',
      'vercel.dev',
      'netlify.app',
      'github.io',
      'web.app',
      'firebaseapp.com',
      'onrender.com',
      'fly.dev',
      'herokuapp.com',
      'azurestaticapps.net',
      'amplifyapp.com',
      'surge.sh',
      'ngrok.app',
      'ngrok-free.app',
      'trycloudflare.com',
      'run.app',
      'cloudfunctions.net',
      'web.core.windows.net',
      'blob.core.windows.net',
      'elasticbeanstalk.com',
      'pythonanywhere.com',
      's3.amazonaws.com',
    ]) {
      expect(SHARED_HOSTING_SUFFIXES, suffix).toContain(suffix);
      for (const host of [suffix, 'shop.' + suffix, 'a.shop.' + suffix]) {
        const cfg = sampleConfig();
        cfg.environments.preview.origins = ['https://preview.example.com', 'https://*.' + host];
        const found = issues(cfg);
        expect(found, host).toHaveLength(1);
        expect(found[0], host).toMatch(new RegExp('^environments\\.preview\\.origins\\.1: the pattern https://\\*\\.' + host.replace(/\./g, '\\.') + ' is too broad: '));
        expect(found[0], host).toContain('List the preview origins exactly, or serve previews from a domain of your own');
        expect(originMatches('https://x.' + host, 'https://*.' + host), host).toBe(false);
      }
    }
    // Regional and bucket names under amazonaws.com are shared too (s3.<region>.amazonaws.com, <bucket>.s3.amazonaws.com).
    for (const host of ['s3.us-east-1.amazonaws.com', 'us-east-1.elasticbeanstalk.com', 'a.run.app', 'z13.web.core.windows.net']) expect(sharedPatternHost(host), host).not.toBeNull();
    // A domain that merely ends in the same letters is not under it.
    expect(sharedPatternHost('myvercel.app')).toBeNull();
    expect(sharedPatternHost('notpages.dev')).toBeNull();
  });

  it('[DEPLOY-007] refuses public registry suffixes as pattern hosts', () => {
    // Registry suffixes under a country code; an ordinary two-label domain stays allowed.
    for (const host of ['co.uk', 'com.au', 'ac.jp', 'org.br']) {
      const cfg = sampleConfig();
      cfg.environments.preview.origins = ['https://*.' + host];
      expect(issues(cfg)[0], host).toContain('is a public registry suffix');
    }
    const own = sampleConfig();
    own.environments.preview.origins = ['https://*.example.com', 'https://*.acme.co'];
    expect(issues(own)).toEqual([]);
  });

  it('[DEPLOY-007] rejects a pattern among the production origins, naming the field', () => {
    const cfg = sampleConfig();
    cfg.environments.production.origins = ['https://app.example.com', 'https://*.example.com'];
    expect(issues(cfg)).toEqual([expect.stringMatching(/^environments\.production\.origins\.1: production origins must be exact/)]);
    // An auth profile is exact too, and a preview profile is accepted on a host its pattern matches.
    const preview = sampleConfig();
    preview.environments.preview.origins = ['https://*.shop.pages.dev'];
    const profile = { mode: 'human_assisted' as const, environment: 'preview' as const, origins: ['https://main.shop.pages.dev'] };
    expect(issues({ ...preview, authProfiles: { sso: profile } })).toEqual([]);
    expect(issues({ ...preview, authProfiles: { sso: { ...profile, origins: ['https://*.shop.pages.dev'] } } }).length).toBeGreaterThan(0);
    expect(issues({ ...preview, authProfiles: { sso: { ...profile, origins: ['https://a.b.shop.pages.dev'] } } })[0]).toContain('is not in the preview allowlist');
  });

  it('[DEPLOY-007] matches one DNS label exactly, and gives the browser exact origins only', () => {
    const p = 'https://*.shop.pages.dev';
    expect(originMatches('https://3f2a1b9c.shop.pages.dev', p)).toBe(true);
    expect(originMatches('https://feature-x.shop.pages.dev', p)).toBe(true);
    for (const o of [
      'https://shop.pages.dev',
      'https://a.b.shop.pages.dev',
      'https://evilshop.pages.dev',
      'https://shop.pages.dev.evil.example',
      'https://x.shop.pages.dev.evil.example',
      'http://x.shop.pages.dev',
      'https://x.shop.pages.dev:8443',
      'https://X.shop.pages.dev',
      'https://*.shop.pages.dev',
      'https://x.shop.pages.dev/',
      'https://-x.shop.pages.dev',
    ])
      expect(originMatches(o, p), o).toBe(false);
    expect(originMatches('https://app.example.com', 'https://app.example.com')).toBe(true);
    expect(originMatches('https://x.app.example.com', 'https://app.example.com')).toBe(false);
    expect(concreteOrigins([p, 'https://preview.example.com'], 'https://3f2a1b9c.shop.pages.dev/pr-7')).toEqual(['https://preview.example.com', 'https://3f2a1b9c.shop.pages.dev']);
    expect(concreteOrigins([p], 'https://evilshop.pages.dev')).toEqual([]);
    expect(concreteOrigins([p])).toEqual([]);
  });

  it('[DEPLOY-008] a hosted deployment refuses a static preview without a build identifier path, naming the fix', () => {
    const cfg = sampleConfig();
    cfg.environments.preview.discovery = [{ type: 'github-deployments' }, { type: 'static', url: 'https://preview.example.com' }];
    const parsed = RepoConfig.parse(cfg);
    expect(hostedConfigIssues(parsed)).toEqual([{ path: 'environments.preview.discovery.1', message: expect.stringContaining('environments.preview.readiness.buildIdPath') }]);
    expect(hostedConfigIssues(RepoConfig.parse({ ...cfg, environments: { ...cfg.environments, preview: { ...cfg.environments.preview, readiness: { buildIdPath: '/build-id' } } } }))).toEqual([]);
    // Production may be static without one: its commit is only compared with the base, never required.
    expect(hostedConfigIssues(RepoConfig.parse(sampleConfig()))).toEqual([]);
  });

  it('[AUTHZ-001, AUTHZ-005, AUTHZ-009] the only setting that runs a review without a person approving it is trust.autoApproveAuthors; every other such key is rejected', () => {
    // The trust block's keys: the person who approves (minimum permission, self-approval), forks, and the one policy.
    expect(Object.keys(TrustPolicy.shape).sort()).toEqual(['allowSelfApproval', 'autoApproveAuthors', 'forks', 'minApproverPermission']);
    expect(issues(sampleConfig({ trust: { autoApproveAuthors: 'write' } }))).toEqual([]);
    for (const key of ['autoApprove', 'autoAuthorize', 'trustedAuthors', 'skipApproval', 'approveAll', 'autoApproveForks', 'trustedUsers']) {
      expect(issues(sampleConfig({ trust: { [key]: ['octocat'] } as never })).length, key).toBeGreaterThan(0);
      expect(issues(sampleConfig({ trust: { [key]: true } as never })).length, key).toBeGreaterThan(0);
      // Not anywhere else in the configuration either.
      expect(issues(sampleConfig({ [key]: true } as never)).length, key).toBeGreaterThan(0);
    }
    expect(issues(sampleConfig({ trust: { minApproverPermission: 'triage' as never } })).length).toBeGreaterThan(0);
    expect(issues(sampleConfig({ trust: { minApproverPermission: 'write', allowSelfApproval: true, forks: { allow: false, allowAuthenticatedProfiles: false } } }))).toEqual([]);
  });

  it('[AUTHZ-009] trust.autoApproveAuthors is off by default and names only write, maintain or admin', () => {
    expect(RepoConfig.parse(sampleConfig()).trust.autoApproveAuthors).toBeUndefined();
    for (const level of ['write', 'maintain', 'admin'] as const) expect(issues(sampleConfig({ trust: { autoApproveAuthors: level } }))).toEqual([]);
    for (const bad of ['read', 'triage', 'none', true, ['octocat']]) expect(issues(sampleConfig({ trust: { autoApproveAuthors: bad as never } })).length, String(bad)).toBeGreaterThan(0);
  });

  it('[STORE-004] refuses audit retention below 90 days', () => {
    expect(issues(sampleConfig({ retention: { auditDays: 30 } })).length).toBeGreaterThan(0);
  });

  it('rejects unknown references and duplicate scenario ids', () => {
    const step = { action: 'navigate' as const, path: '/' };
    expect(issues(sampleConfig({ routes: { include: [{ path: '/a', authProfile: 'ghost' }] } }))[0]).toContain('unknown authentication profile');
    expect(
      issues(
        sampleConfig({
          scenarios: [
            { id: 's', route: '/', steps: [step] },
            { id: 's', route: '/', steps: [step] },
          ],
        }),
      )[0],
    ).toContain('duplicate scenario id');
  });

  it('uses SHA fixtures of the right shape', () => {
    expect(SHA_A).toHaveLength(40);
  });
});
