/**
 * Dashboard screens rendered to HTML from what a real local Yomorai server
 * returns. Data reaches each screen through the dashboard's own API client
 * and query functions; nothing on screen is written by the test. The
 * browser end-to-end suite (apps/web/tests) covers interaction; this covers
 * what each screen shows for a given caller and backend state.
 */
import { useCaller } from './env.ts';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import type { CreateTokenResponse, EvidenceView, Finding, UsageResponse } from '@yomorai/schemas';
import { createLocalEngine, type LocalEngine } from '../../../../packages/adapters-node/src/local.ts';
import { startLocalServer, type LocalServer } from '../../../../packages/adapters-node/src/server.ts';
import { sampleObservation } from '../../../../packages/schemas/src/testing.ts';
import { sampleCandidate, sampleEvidence, sampleFinding, sampleReview, sampleUsage } from '../../../../packages/storage/src/testing.ts';
import { sampleConfig } from '../../../../verification/e2e/review.ts';
import { getJson, isApiFailure, onDemand, repoPath, sendJson } from '../api/client.ts';
import { fetchAuditVerify, fetchReviewSpend, fetchReviews, fetchSpend, keys, retryUnlessClientError } from '../api/queries.ts';
import { ReviewList } from '../screens/ReviewList.tsx';
import { Repositories } from '../screens/Repositories.tsx';
import { Settings } from '../screens/Settings.tsx';
import { Tests } from '../screens/Tests.tsx';
import { Usage } from '../screens/Usage.tsx';
import { Amount, SpendNotice } from '../components/Spend.tsx';
import { ErrorPanel } from '../components/ui.tsx';
import { SETTINGS_SECTIONS } from '../screens/settings/sections.ts';
import { pick, regionsOf, supportedBy } from '../lib/evidence.ts';

const REPO = 'larkspur/shop';
const EMPTY = 'larkspur/empty';
const month = new Date().toISOString().slice(0, 7);

interface Backend {
  engine: LocalEngine;
  server: LocalServer;
}

async function backend(repository: string): Promise<Backend> {
  const engine = await createLocalEngine({
    repository,
    configVersion: 'test',
    actor: 'local:maintainer',
    config: sampleConfig({ production: 'https://shop.example.com', preview: 'https://preview.shop.example.com' }),
  });
  const server = await startLocalServer({ engine, port: 0, actor: 'local:maintainer' });
  return { engine, server };
}

let shop: Backend;
let empty: Backend;
let readToken: string;

beforeAll(async () => {
  [shop, empty] = await Promise.all([backend(REPO), backend(EMPTY)]);
  // One review awaiting approval and two test candidates, stored as the engine stores them.
  await shop.engine.store.saveReview(sampleReview({ id: 'rev-1', target: { repository: REPO, prNumber: 7, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) }, author: 'dev-ada' }));
  await shop.engine.store.saveTestCandidates([
    sampleCandidate({ id: 'tc-1', reviewId: 'rev-1', name: 'filters open', preservedBehaviour: 'Filters can be opened from the product list' }),
    sampleCandidate({
      id: 'tc-2',
      reviewId: 'rev-1',
      name: 'sort by price',
      preservedBehaviour: 'Sorting by price reorders the grid',
      state: 'approved',
      decidedBy: 'local:maintainer',
      decidedAt: new Date().toISOString(),
    }),
  ]);
  await shop.engine.store.appendUsage([sampleUsage({ id: 'use-1', reviewId: 'rev-1', at: new Date().toISOString() })], REPO);
  useCaller(shop.server.url, shop.server.token);
  const created = await sendJson<CreateTokenResponse>('POST', repoPath(REPO) + '/tokens', { name: 'read-only viewer', scopes: ['read'] });
  readToken = created.secret;
});

afterAll(async () => {
  for (const b of [shop, empty]) {
    await b.server.close();
    await b.engine.close();
  }
});

/** Loads what each screen asks for through the dashboard's own query functions, then renders the screen. */
async function render(repository: string, path: string, pattern: string, screen: () => ReactElement, load: (qc: QueryClient) => Promise<unknown>[] = () => []): Promise<string> {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await Promise.all([
    qc.prefetchQuery({ queryKey: keys.me, queryFn: () => getJson(`/api/me`) }),
    qc.prefetchQuery({ queryKey: keys.repos, queryFn: () => getJson('/api/repos') }),
    qc.prefetchQuery({ queryKey: keys.repo(repository), queryFn: () => getJson(repoPath(repository)) }),
    ...load(qc),
  ]);
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(MemoryRouter, { initialEntries: [path] }, createElement(Routes, null, createElement(Route, { path: pattern, element: screen() }))),
    ),
  );
}

const reviews = (repository: string) => (qc: QueryClient) => [
  qc.prefetchInfiniteQuery({
    queryKey: keys.reviews(repository),
    queryFn: ({ pageParam }: { pageParam: string | null }) => fetchReviews(repository, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last: { nextCursor: string | null }) => last.nextCursor,
  }),
];
const tests = (repository: string) => (qc: QueryClient) => [qc.prefetchQuery({ queryKey: keys.tests(repository), queryFn: () => getJson(repoPath(repository) + '/tests') })];
const usage = (repository: string) => (qc: QueryClient) => [qc.prefetchQuery({ queryKey: keys.usage(repository, month), queryFn: () => getJson(repoPath(repository) + '/usage?month=' + month) })];
const config = (repository: string) => (qc: QueryClient) => [qc.prefetchQuery({ queryKey: keys.config(repository), queryFn: () => getJson(repoPath(repository) + '/config') })];

/** Every <button> and form control in the markup, with whether it is disabled. */
function controls(html: string): { tag: string; label: string; disabled: boolean }[] {
  return [...html.matchAll(/<(button|select|textarea)\b([^>]*)>([\s\S]*?)<\/\1>|<(input)\b([^>]*)>/g)].map((m) => ({
    tag: m[1] ?? m[4]!,
    label: (m[3] ?? '')
      .replace(/<[^>]+>/g, '')
      .trim()
      .slice(0, 40),
    disabled: /\sdisabled=""/.test(m[2] ?? m[5]!),
  }));
}

async function status(fn: () => Promise<unknown>): Promise<number> {
  try {
    await fn();
    return 200;
  } catch (e) {
    if (isApiFailure(e)) return e.status;
    throw e;
  }
}

describe('dashboard: access control', () => {
  it('[DASH-001] a read-only caller sees the data, and every control that would change it is disabled', async () => {
    useCaller(shop.server.url, readToken);
    const me = await getJson<{ repositories: { repository: string; permission: string; canApprove: boolean }[] }>('/api/me');
    expect(me.repositories.find((r) => r.repository === REPO)).toMatchObject({ canApprove: false });

    const list = await render(REPO, `/${REPO}/reviews`, '/:owner/:repo/reviews', () => createElement(ReviewList), reviews(REPO));
    expect(list).toContain('data-testid="review-row"');
    const approve = controls(list).filter((c) => c.label.startsWith('Approve'));
    expect(approve.length).toBe(1);
    expect(approve.every((c) => c.disabled)).toBe(true);

    const candidates = await render(REPO, `/${REPO}/tests`, '/:owner/:repo/tests', () => createElement(Tests), tests(REPO));
    expect(candidates).toContain('Filters can be opened from the product list');
    const decisions = controls(candidates).filter((c) => ['Approve', 'Reject', 'Export…'].includes(c.label));
    expect(decisions.map((c) => c.label).sort()).toEqual(['Approve', 'Export…', 'Reject']);
    expect(decisions.every((c) => c.disabled)).toBe(true);
    expect(candidates).toContain('you have read');

    const settings = await render(REPO, `/${REPO}/settings/environments`, '/:owner/:repo/settings/:section', () => createElement(Settings), config(REPO));
    expect(settings).not.toContain('data-testid="save-config"');

    const spend = await render(REPO, `/${REPO}/usage`, '/:owner/:repo/usage', () => createElement(Usage), usage(REPO));
    const edit = controls(spend).find((c) => c.label === 'Edit budgets and limits');
    expect(edit?.disabled).toBe(true);
  });

  it('[DASH-001] the API refuses every mutation from a read-only caller with 403, and nothing changes', async () => {
    useCaller(shop.server.url, shop.server.token);
    const before = await getJson<{ version: string }>(repoPath(REPO) + '/config');
    useCaller(shop.server.url, readToken);
    expect(await status(() => sendJson('PUT', repoPath(REPO) + '/config', { config: {} }))).toBe(403);
    expect(await status(() => sendJson('POST', '/api/tests/tc-1/decision', { decision: 'approve' }))).toBe(403);
    expect(await status(() => sendJson('POST', '/api/reviews/rev-1/approve', { sha: 'b'.repeat(40) }))).toBe(403);
    expect(await status(() => sendJson('POST', repoPath(REPO) + '/reviews', { prNumber: 7 }))).toBe(403);
    expect(await status(() => sendJson('POST', repoPath(REPO) + '/tokens', { name: 'escalate', scopes: ['admin'] }))).toBe(403);
    expect((await getJson<{ state: string }>('/api/tests/tc-1')).state).toBe('proposed');
    expect((await getJson<{ review: { state: string } }>('/api/reviews/rev-1')).review.state).toBe('pending_approval');
    useCaller(shop.server.url, shop.server.token);
    expect((await getJson<{ version: string }>(repoPath(REPO) + '/config')).version).toBe(before.version);
  });

  it('[DASH-001] without credentials nothing is returned', async () => {
    useCaller(shop.server.url, 'not-a-token');
    expect(await status(() => getJson('/api/me'))).toBe(401);
    expect(await status(() => getJson(repoPath(REPO) + '/reviews'))).toBe(401);
    expect(await status(() => getJson('/api/tests/tc-1'))).toBe(401);
  });
});

describe('dashboard: honest data', () => {
  it('[DASH-007] a repository with no reviews shows an empty state with setup guidance and no example rows', async () => {
    useCaller(empty.server.url, empty.server.token);
    const page = await fetchReviews(EMPTY, null);
    expect(page.items).toEqual([]);
    const html = await render(EMPTY, `/${EMPTY}/reviews`, '/:owner/:repo/reviews', () => createElement(ReviewList), reviews(EMPTY));
    expect(html).toContain('No reviews yet');
    expect(html).toContain('Check the configuration');
    expect(html).toContain('/yomorai approve');
    expect(html).not.toContain('data-testid="review-row"');
    expect(html).not.toContain('<table');
    // No pull request number, SHA or price appears that the backend did not return.
    expect(html).not.toMatch(/#\d+/);
    expect(html).not.toMatch(/\b[0-9a-f]{7,40}\b/);
    expect(html).not.toMatch(/\$\d/);
  });

  it('[DASH-007] the repository list shows exactly the repositories the backend returns', async () => {
    useCaller(empty.server.url, empty.server.token);
    const listed = await getJson<{ repository: string }[]>('/api/repos');
    const html = await render(EMPTY, '/', '/', () => createElement(Repositories));
    const rows = [...html.matchAll(/data-testid="repo-row"/g)].length;
    expect(rows).toBe(listed.length);
    for (const r of listed) expect(html).toContain(r.repository);
    expect(html).not.toContain(REPO);
  });

  it('[DASH-007] an empty candidate list and empty usage show empty states, not sample rows', async () => {
    useCaller(empty.server.url, empty.server.token);
    const t = await render(EMPTY, `/${EMPTY}/tests`, '/:owner/:repo/tests', () => createElement(Tests), tests(EMPTY));
    expect(t).not.toContain('data-testid="test-row"');
    const u = await render(EMPTY, `/${EMPTY}/usage`, '/:owner/:repo/usage', () => createElement(Usage), usage(EMPTY));
    const data = await getJson<UsageResponse>(repoPath(EMPTY) + '/usage?month=' + month);
    expect(data.byReview).toEqual([]);
    expect(u).not.toContain('data-testid="budget-warning"');
  });
});

describe('dashboard: review list and candidates', () => {
  it('[DASH-003] the review list shows the status, head SHA and pull request the backend returned', async () => {
    useCaller(shop.server.url, shop.server.token);
    const page = await fetchReviews(REPO, null);
    const html = await render(REPO, `/${REPO}/reviews`, '/:owner/:repo/reviews', () => createElement(ReviewList), reviews(REPO));
    expect([...html.matchAll(/data-testid="review-row"/g)].length).toBe(page.items.length);
    expect(html).toContain('#7');
    expect(html).toContain(page.items[0]!.headSha.slice(0, 7));
    expect(html).toMatch(/Awaiting approval|Pending approval/i);
  });

  it('[DASH-005] candidates show preserved behaviour, generated code and self-check; a maintainer may decide', async () => {
    useCaller(shop.server.url, shop.server.token);
    const html = await render(REPO, `/${REPO}/tests`, '/:owner/:repo/tests', () => createElement(Tests), tests(REPO));
    expect([...html.matchAll(/data-testid="test-row"/g)].length).toBe(2);
    expect(html).toContain('Filters can be opened from the product list');
    expect(html).toContain('filters open');
    expect(html).toMatch(/passed/);
    const decide = controls(html).filter((c) => c.label === 'Approve' || c.label === 'Reject');
    expect(decide.length).toBe(2);
    expect(decide.every((c) => !c.disabled)).toBe(true);
  });

  it('[DASH-005] a maintainer rejects a candidate: its state becomes rejected and the decision is audited', async () => {
    useCaller(shop.server.url, shop.server.token);
    const decided = await sendJson<{ state: string }>('POST', '/api/tests/tc-1/decision', { decision: 'reject' });
    expect(decided.state).toBe('rejected');
    expect((await getJson<{ state: string }>('/api/tests/tc-1')).state).toBe('rejected');
    const audit = await getJson<{ action: string; subject?: string; details?: Record<string, unknown> }[]>(repoPath(REPO) + '/audit?limit=100');
    expect(audit.some((r) => /test_candidate.*reject|reject.*test_candidate/i.test(r.action))).toBe(true);
  });
});

describe('dashboard: settings and usage', () => {
  it('[DASH-002] a production allowlist entry that is not an HTTPS origin is rejected with a field-level error, and nothing is saved', async () => {
    useCaller(shop.server.url, shop.server.token);
    const current = await getJson<{ version: string; config: { environments: { production: { origins: string[] } } } }>(repoPath(REPO) + '/config');
    const draft = structuredClone(current.config);
    draft.environments.production.origins = ['http://shop.example.com/checkout'];
    const checked = await sendJson<{ ok: boolean; issues: { path: string; message: string }[] }>('POST', repoPath(REPO) + '/config/validate', { config: draft });
    expect(checked.ok).toBe(false);
    expect(checked.issues.map((i) => i.path)).toContain('environments.production.origins.0');
    let failure: unknown = null;
    try {
      await sendJson('PUT', repoPath(REPO) + '/config', { config: draft });
    } catch (e) {
      failure = e;
    }
    expect(isApiFailure(failure) && failure.status).toBe(422);
    expect(isApiFailure(failure) && failure.issues.map((i) => i.path)).toContain('environments.production.origins.0');
    expect((await getJson<{ version: string }>(repoPath(REPO) + '/config')).version).toBe(current.version);
  });

  it('[DASH-006] usage warns once committed plus reserved spend reaches 80% of the monthly budget, and not before', async () => {
    useCaller(shop.server.url, shop.server.token);
    const scope = 'repo:' + REPO + ':' + month;
    const limitUsd = 10;
    const before = await render(REPO, `/${REPO}/usage`, '/:owner/:repo/usage', () => createElement(Usage), usage(REPO));
    expect(before).not.toContain('data-testid="budget-warning"');
    // 50% spent and settled, then 25% reserved: 75%, still below the line.
    shop.engine.ledger.reserve({ opId: 'op-1', reviewId: 'rev-1', amountUsd: 5, scopes: [{ scope, limitUsd }] });
    shop.engine.ledger.settle('op-1', 5);
    shop.engine.ledger.reserve({ opId: 'op-2', reviewId: 'rev-1', amountUsd: 2.5, scopes: [{ scope, limitUsd }] });
    const below = await render(REPO, `/${REPO}/usage`, '/:owner/:repo/usage', () => createElement(Usage), usage(REPO));
    expect(below).not.toContain('data-testid="budget-warning"');
    // A further 5% reserved: committed plus reserved is 80%.
    shop.engine.ledger.reserve({ opId: 'op-3', reviewId: 'rev-1', amountUsd: 0.5, scopes: [{ scope, limitUsd }] });
    const data = await getJson<UsageResponse>(repoPath(REPO) + '/usage?month=' + month);
    const row = data.budgets.find((b) => b.scope === scope)!;
    expect(row.committedUsd + row.reservedUsd).toBeCloseTo(8, 6);
    expect(row.warning).toBe(true);
    const at = await render(REPO, `/${REPO}/usage`, '/:owner/:repo/usage', () => createElement(Usage), usage(REPO));
    expect(at).toContain('data-testid="budget-warning"');
    expect(at).toContain('at 80% or more');
    shop.engine.ledger.releaseAll('rev-1');
  });
});

/** Column headers of the first table in the markup, in order. */
const headers = (html: string): string[] => [...(/<thead>([\s\S]*?)<\/thead>/.exec(html)?.[1] ?? '').matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, '').trim());

describe('dashboard: design specification', () => {
  it('[DASH-009] the review list has the columns of §3.2 in order, and names the SHA each Approve button approves', async () => {
    useCaller(shop.server.url, shop.server.token);
    const html = await render(REPO, `/${REPO}/reviews`, '/:owner/:repo/reviews', () => createElement(ReviewList), reviews(REPO));
    expect(headers(html)).toEqual(['Status', 'Pull request', 'Head', 'Findings', 'Evidence', 'Cost', 'Age', 'Actions']);
    for (const filter of ['Status', 'Author', 'Has regression', 'Awaiting approval']) expect(html).toContain(filter);
    expect(html).toMatch(/Approve <span class="mono">bbbbbbb<\/span>/);
  });

  it('[DASH-009] tests, usage and settings carry the structure of §3.5, §3.6 and §3.8', async () => {
    useCaller(shop.server.url, shop.server.token);
    const t = await render(REPO, `/${REPO}/tests`, '/:owner/:repo/tests', () => createElement(Tests), tests(REPO));
    // §3.5: name, route, preserved behaviour, self-check result, state.
    expect(headers(t)).toEqual(['Name', 'Route', 'Preserves', 'Self-check', 'State']);
    const u = await render(REPO, `/${REPO}/usage`, '/:owner/:repo/usage', () => createElement(Usage), usage(REPO));
    expect(u).toContain('type="month"');
    for (const legend of ['committed', 'reserved', 'remaining']) expect(u).toContain(legend);
    expect(headers(u).slice(0, 2)).toEqual(['Meter', 'Subject']);
    expect(u).toContain('Browser time');
    expect(SETTINGS_SECTIONS.map((x) => x.title)).toEqual([
      'General and triggers',
      'Trust and approval',
      'Production pre-capture',
      'Environments and allowlists',
      'Routes and scenarios',
      'Authentication profiles',
      'Analysis thresholds and masks',
      'Models',
      'Retention',
      'Budgets and limits',
      'API tokens',
    ]);
    const settings = await render(REPO, `/${REPO}/settings/general`, '/:owner/:repo/settings/:section', () => createElement(Settings), config(REPO));
    for (const section of SETTINGS_SECTIONS) expect(settings).toContain(section.title);
  });
});

describe('dashboard: evidence viewer', () => {
  const view = (id: string, environment: 'production' | 'preview', checkpoint: string, status: EvidenceView['status'] = 'verified'): EvidenceView => ({
    ...sampleEvidence({ id, kind: 'screenshot', metadata: { environment, scenarioId: 'sc-1', checkpoint } }),
    status,
    contentUrl: '/api/evidence/' + id + '/content',
  });
  const finding = (over: Partial<Finding> = {}): Finding =>
    sampleFinding({
      productionEvidence: ['p-final'],
      previewEvidence: ['v-final'],
      observation: sampleObservation({
        kind: 'overlay',
        checkpoint: 'final',
        region: null,
        facts: {
          previewBox: { x: 276, y: 524, width: 238, height: 37 },
          productionBox: { x: 276, y: 484, width: 238, height: 37 },
          overlayBox: { x: 276, y: 524, width: 238, height: 37 },
          controls: [{ selector: 'body/main/form/button[1]', box: { x: 300, y: 530, width: 120, height: 40 } }],
          pixelRegions: [{ x: 260, y: 500, width: 280, height: 80 }],
        },
      }),
      ...over,
    });

  it("[DASH-004] the stage shows the production and preview captures of the finding's own checkpoint, never another one", () => {
    const items = [view('p-start', 'production', 'start'), view('p-final', 'production', 'final'), view('v-start', 'preview', 'start'), view('v-final', 'preview', 'final')];
    const at = { scenarioId: 'sc-1', checkpoint: 'final' };
    expect(pick(items, 'screenshot', 'production', at)?.id).toBe('p-final');
    expect(pick(items, 'screenshot', 'preview', at)?.id).toBe('v-final');
    // Without a capture in that scenario there is nothing to show, rather than a capture of something else.
    expect(pick(items, 'screenshot', 'preview', { scenarioId: 'sc-other', checkpoint: 'final' })).toBeNull();
    expect(pick(items, 'screenshot', 'preview', null)).toBeNull();
  });

  it('[DASH-004] every region the observation names is outlined: the moved element in each environment, the overlay, covered controls and diff pixels', () => {
    const regions = regionsOf(finding());
    expect(regions.map((r) => [r.kind, r.env])).toEqual([
      ['finding', 'preview'],
      ['finding', 'production'],
      ['control', 'preview'],
      ['pixels', 'both'],
    ]);
    // The overlay box equals the preview box and is outlined once.
    expect(regions.filter((r) => r.box.y === 524 && r.box.x === 276)).toHaveLength(1);
    expect(regions.find((r) => r.kind === 'pixels')!.box).toEqual({ x: 260, y: 500, width: 280, height: 80 });
  });

  it('[DASH-004] provenance decides support: a finding is unsupported when any cited item failed verification, expired or is missing', () => {
    const f = finding();
    const index = (prod: EvidenceView['status'] | null, prev: EvidenceView['status'] | null) =>
      new Map([...(prod ? [['p-final', view('p-final', 'production', 'final', prod)] as const] : []), ...(prev ? [['v-final', view('v-final', 'preview', 'final', prev)] as const] : [])]);
    expect(supportedBy(f, index('verified', 'verified'))).toBe(true);
    expect(supportedBy(f, index('verified', 'integrity_failed'))).toBe(false);
    expect(supportedBy(f, index('expired', 'verified'))).toBe(false);
    expect(supportedBy(f, index('verified', null))).toBe(false);
    expect(supportedBy(f, null)).toBeNull();
  });
});

describe('dashboard: accessibility of rendered screens', () => {
  const styles = ['tokens', 'base', 'app', 'review', 'viewer'].map((n) => readFileSync(new URL('../styles/' + n + '.css', import.meta.url), 'utf8')).join('\n');
  const axeSource = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

  it('[DASH-008] axe finds no serious or critical violations in empty, read-only, warning and populated states at 375px and 1440px', async () => {
    useCaller(shop.server.url, shop.server.token);
    shop.engine.ledger.reserve({ opId: 'a11y-op', reviewId: 'rev-1', amountUsd: 9, scopes: [{ scope: 'repo:' + REPO + ':' + month, limitUsd: 10 }] });
    const pages: [string, string][] = [
      ['reviews', await render(REPO, `/${REPO}/reviews`, '/:owner/:repo/reviews', () => createElement(ReviewList), reviews(REPO))],
      ['tests', await render(REPO, `/${REPO}/tests`, '/:owner/:repo/tests', () => createElement(Tests), tests(REPO))],
      ['usage with a budget warning', await render(REPO, `/${REPO}/usage`, '/:owner/:repo/usage', () => createElement(Usage), usage(REPO))],
    ];
    shop.engine.ledger.releaseAll('rev-1');
    useCaller(shop.server.url, readToken);
    pages.push(['tests, read only', await render(REPO, `/${REPO}/tests`, '/:owner/:repo/tests', () => createElement(Tests), tests(REPO))]);
    pages.push(['settings, read only', await render(REPO, `/${REPO}/settings/general`, '/:owner/:repo/settings/:section', () => createElement(Settings), config(REPO))]);
    useCaller(empty.server.url, empty.server.token);
    pages.push(['empty reviews', await render(EMPTY, `/${EMPTY}/reviews`, '/:owner/:repo/reviews', () => createElement(ReviewList), reviews(EMPTY))]);
    pages.push(['repositories', await render(EMPTY, '/', '/', () => createElement(Repositories))]);

    const browser = await chromium.launch({ headless: true });
    const failures: string[] = [];
    try {
      for (const width of [375, 1440]) {
        for (const theme of ['night', 'paper']) {
          const page = await browser.newPage({ viewport: { width, height: 900 } });
          for (const [name, body] of pages) {
            await page.setContent(`<!doctype html><html lang="en" data-theme="${theme}"><head><title>${name}</title><style>${styles}</style></head><body><main id="main">${body}</main></body></html>`);
            await page.addScriptTag({ content: axeSource });
            const found = await page.evaluate(async () => {
              const axe = (window as unknown as { axe: { run: (ctx: Document, o: object) => Promise<{ violations: { id: string; impact: string | null; nodes: { target: string[] }[] }[] }> } }).axe;
              const r = await axe.run(document, { resultTypes: ['violations'] });
              return r.violations
                .filter((v) => v.impact === 'serious' || v.impact === 'critical')
                .map(
                  (v) =>
                    v.id +
                    ' ' +
                    v.nodes
                      .slice(0, 3)
                      .map((n) => n.target.join(' '))
                      .join(' | '),
                );
            });
            for (const v of found) failures.push(`${name} at ${width}px (${theme}): ${v}`);
          }
          await page.close();
        }
      }
    } finally {
      await browser.close();
    }
    expect(failures).toEqual([]);
  }, 120_000);
});

describe('dashboard: spend checked while it is written', () => {
  const view = {
    scope: { kind: 'review' as const, id: 'rev_1', period: null },
    totals: { totalMicros: 12_345, byCategory: { model: 12_345 }, byModel: {}, byStage: {}, entries: 3 },
    byDay: {},
    byMonth: {},
    modelCalls: [],
    priceTable: { version: '2026-12-01.1', date: '2026-12-01' },
    verified: false,
    notice: 'Estimated cost.',
  };

  /** Answers every request with `body`, as a server sending a malformed response would. */
  const answering = async <T>(body: unknown, run: () => Promise<T>): Promise<T> => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    try {
      return await run();
    } finally {
      globalThis.fetch = real;
    }
  };
  const failure = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => e,
    );

  it('[AUDIT-008, AUDIT-005] the audit check and spend are read through their schemas: a malformed response is an error, never a verdict', async () => {
    for (const bad of [{ ok: true }, { ok: true, records: '12' }, { ok: false, growing: true }, { ok: false, brokenAtSeq: 3 }, { ok: 'yes', records: 1 }]) {
      const e = await answering(bad, () => failure(fetchAuditVerify()));
      expect(isApiFailure(e), JSON.stringify(bad)).toBe(true);
    }
    expect(await answering({ ok: false, growing: true, verifiedThroughSeq: 4, reason: 'kept growing', checkedAt: '2026-12-01T00:00:00.000Z' }, () => fetchAuditVerify())).toMatchObject({
      growing: true,
    });
    for (const bad of [
      { ...view, verified: 'yes' },
      { ...view, stillWriting: false },
      { ...view, totals: undefined },
    ]) {
      expect(isApiFailure(await answering(bad, () => failure(fetchReviewSpend('rev-1'))))).toBe(true);
      expect(isApiFailure(await answering(bad, () => failure(fetchSpend(REPO, month, 'repository'))))).toBe(true);
    }
    expect(await answering({ ...view, stillWriting: true }, () => fetchReviewSpend('rev-1'))).toMatchObject({ stillWriting: true, verified: false });
  });

  it('[AUDIT-008, AUDIT-005] a response the dashboard cannot read says so, and is not retried', async () => {
    const e = await answering({ ok: true }, () => failure(fetchAuditVerify()));
    expect(isApiFailure(e) && e.unreadable).toBe(true);
    expect(retryUnlessClientError(0, e)).toBe(false);
    const panel = renderToStaticMarkup(createElement(ErrorPanel, { error: e }));
    expect(panel).toContain('The server sent something the dashboard cannot read');
    expect(panel).not.toContain('could not be reached');
    // A network failure is still retried, and still says the server could not be reached.
    const offline = await answering(null, () => failure(Promise.reject(new (class extends Error {})('x'))));
    expect(retryUnlessClientError(0, offline)).toBe(true);
  });

  it('[AUDIT-008] a part of the dashboard that could not be downloaded says to reload, and is downloaded again next time', async () => {
    let calls = 0;
    const load = onDemand(async () => {
      calls++;
      if (calls === 1) throw new TypeError('Failed to fetch dynamically imported module');
      return { ready: true };
    });
    const e = await failure(load());
    expect(isApiFailure(e) && e.loadFailed).toBe(true);
    expect((e as Error).message).toContain('Reload the page');
    expect(renderToStaticMarkup(createElement(ErrorPanel, { error: e }))).toContain('Part of the dashboard could not load');
    expect(retryUnlessClientError(0, e)).toBe(true);
    expect(await load()).toEqual({ ready: true });
    expect(await load()).toEqual({ ready: true });
    expect(calls).toBe(2);
  });

  it('[AUDIT-008, BUDGET-008] a ledger still being written gets a quiet note, not the red "cannot be verified" banner; a failed check keeps it', () => {
    const writing = renderToStaticMarkup(
      createElement('div', null, createElement(SpendNotice, { view: { ...view, stillWriting: true } }), createElement(Amount, { micros: 1, verified: false, stillWriting: true })),
    );
    expect(writing).toContain('data-testid="spend-still-writing"');
    expect(writing).toContain('being written');
    expect(writing).not.toContain('spend-unverified');
    expect(writing).not.toContain('signal');
    const broken = renderToStaticMarkup(createElement('div', null, createElement(SpendNotice, { view }), createElement(Amount, { micros: 1, verified: false })));
    expect(broken).toContain('data-testid="spend-unverified"');
    expect(broken).toContain('Totals cannot be verified');
    expect(broken).not.toContain('spend-still-writing');
  });
});
