import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test as base, expect, type Page } from '@playwright/test';
import type {
  AuditRecord,
  CreateTokenResponse,
  EvidenceView,
  Finding,
  FindingDetail,
  MeResponse,
  MemoryEntry,
  NoiseCandidate,
  Page as ApiPage,
  RepoSettings,
  ReviewDetail,
  ReviewSummary,
  SpendView,
  StartReviewResponse,
  TestCandidate,
  UsageResponse,
} from '@yomorai/schemas';
import type { BackendInfo, BackendManifest } from './backend.ts';
import { manifestPath } from './global-setup.ts';

/**
 * The dashboard against real backends. Every number on screen is compared
 * with what the API returned for the same review; nothing here is a fixture.
 */
/** The backends of this worker's slot (tests/global-setup.ts). */
const manifest = (): BackendManifest => JSON.parse(readFileSync(manifestPath(base.info().parallelIndex), 'utf8')) as BackendManifest;
type Name = keyof BackendManifest['backends'];
const be = (name: Name): BackendInfo => manifest().backends[name];
const R = '/larkspur/shop';
const axeSource = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

async function api<T>(name: Name, path: string, init: RequestInit = {}, token?: string): Promise<{ status: number; body: T }> {
  const b = be(name);
  const res = await fetch(b.url + path, {
    ...init,
    headers: { authorization: 'Bearer ' + (token ?? b.token), 'content-type': 'application/json', ...(init.headers as Record<string, string> | undefined) },
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

/** Opens a dashboard path, signed in with the backend's token (or the one given). */
async function open(page: Page, name: Name, path: string, token?: string): Promise<void> {
  const b = be(name);
  await page.goto(b.url + path + '#token=' + (token ?? b.token));
}

const usd = (value: number | null) => {
  if (value === null) return '—';
  const abs = Math.abs(value);
  const digits = abs >= 1 ? 2 : abs >= 0.01 ? 3 : abs >= 0.0001 ? 5 : 8;
  return '$' + value.toFixed(digits);
};

/**
 * Finding ids are numbered in analysis order, and how many environmental
 * differences (the ticking clock) a run records varies, so tests pick a
 * finding by what it is rather than by its position.
 */
async function findingWhere(name: Name, what: string, pred: (f: Finding) => boolean): Promise<string> {
  const { body } = await api<Finding[]>(name, '/api/reviews/' + be(name).reviewId + '/findings');
  const f = body.find(pred);
  expect(f, 'the ' + name + ' review has ' + what).toBeDefined();
  return f!.id;
}
const orderSummaryShift = () => findingWhere('visual', 'a layout-shift finding for the order summary', (x) => x.observation.kind === 'layout_shift' && x.observation.summary.includes('Order summary'));
const assessedFinding = () =>
  findingWhere(
    'visual',
    'a finding with an AI assessment whose proposal the gate changed',
    (x) => x.assessment !== null && x.gate.proposed !== null && (x.gate.proposed !== x.gate.decided || x.gate.proposedSeverity !== x.gate.decidedSeverity),
  );
const buttonNameViolation = () =>
  findingWhere('a11y', 'a new button-name axe violation', (x) => x.observation.kind === 'axe_violation' && x.observation.summary.startsWith('New accessibility violation button-name'));
/** Integer micro-dollars as the dashboard shows them. */
const usdMicros = (micros: number) => (micros === 0 ? '$0.00' : usd(micros / 1_000_000));
/** The signed-in caller of a backend, as the API names it (the local server's actor). */
const actorOf = async (name: Name): Promise<string> => (await api<MeResponse>(name, '/api/me')).body.user.login;
const thisMonth = () => new Date().toISOString().slice(0, 7);
type MemoryView = { entries: (MemoryEntry & { active: boolean })[]; candidates: NoiseCandidate[] };
const brokenDialog = () =>
  findingWhere('functional', 'a broken-dialog finding', (x) => x.observation.kind === 'broken_modal' && x.observation.summary.includes('leaves a dialog open in production and no dialog in preview'));

/** Every test also checks that no request left the dashboard's origin. */
const test = base.extend<{ offOrigin: string[] }>({
  offOrigin: [
    async ({ page }, use) => {
      const seen: string[] = [];
      const origins = Object.values(manifest().backends).map((b) => new URL(b.url).origin);
      page.on('request', (r) => {
        const u = r.url();
        if (u.startsWith('data:') || u.startsWith('blob:')) return;
        if (!origins.includes(new URL(u).origin)) seen.push(u);
      });
      await use(seen);
      expect(seen, 'requests that left the origin').toEqual([]);
    },
    { auto: true },
  ],
});

test.describe('repositories and reviews', () => {
  test('[DASH-007] the repository list shows the real repository; a repository with no reviews has an empty state with no example rows', async ({ page }) => {
    await open(page, 'visual', '/');
    const row = page.getByTestId('repo-row');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('larkspur/shop');
    await expect(row).toContainText('Tidy footer spacing');

    await open(page, 'empty', '/');
    await expect(page.getByTestId('repo-row')).toContainText('No reviews yet.');
    await open(page, 'empty', R + '/reviews');
    await expect(page.getByRole('heading', { name: 'No reviews yet' })).toBeVisible();
    await expect(page.getByTestId('review-row')).toHaveCount(0);
    await expect(page.locator('table')).toHaveCount(0);
    for (const screen of ['tests', 'audit']) {
      await open(page, 'empty', R + '/' + screen);
      await expect(page.locator('.state-panel')).toBeVisible();
      await expect(page.locator('tbody tr')).toHaveCount(0);
    }
  });

  test('[CLI-010] a local review is listed under its repository with its branch, commit subject and author; one stored as local/review is listed read-only', async ({ page }) => {
    const b = be('local');
    await open(page, 'local', '/');
    const repos = page.getByTestId('repo-row');
    await expect(repos).toHaveCount(2);
    await expect(repos.first()).toContainText('acme/shop');
    await expect(repos.first()).toContainText('hero-note');
    await expect(repos.first()).toContainText('Add a note to the hero');
    await expect(repos.nth(1)).toContainText('local/review');
    await expect(repos.nth(1)).toContainText('read permission');

    await open(page, 'local', '/acme/shop/reviews');
    const row = page.getByTestId('review-row');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('hero-note');
    await expect(row).toContainText('Add a note to the hero');
    await expect(row).toContainText('by Ada Lovelace');
    await expect(row).not.toContainText('#0');
    await expect(row).not.toContainText('Pull request');

    await open(page, 'local', '/acme/shop/reviews/' + b.reviewId);
    const head = page.locator('header.review-head');
    await expect(head.getByRole('heading', { level: 1 })).toHaveText('Add a note to the hero');
    await expect(head.locator('.rh-crumbs')).toContainText('branch hero-note');
    await expect(head.locator('.rh-crumbs')).not.toContainText('PR #');
    await expect(head).toContainText('by Ada Lovelace');
    await expect(head.getByRole('button', { name: 'Re-run' })).toBeDisabled();

    await open(page, 'local', '/local/review/reviews');
    const older = page.getByTestId('review-row');
    await expect(older).toHaveCount(1);
    await expect(older).toContainText('Local review');
    await expect(older).not.toContainText('#0');
  });

  test('[DASH-003] the review list shows status, head SHA and classification counts from the API', async ({ page }) => {
    const { body } = await api<ApiPage<ReviewSummary>>('visual', '/api/repos/larkspur/shop/reviews');
    const s = body.items[0]!;
    await open(page, 'visual', R + '/reviews');
    const row = page.getByTestId('review-row');
    await expect(row).toHaveCount(body.items.length);
    await expect(row.first()).toContainText('Completed');
    await expect(row.first()).toContainText(s.headSha.slice(0, 7));
    await expect(row.first()).toContainText('#' + s.prNumber);
    for (const [cls, label] of [
      ['unintended_change', 'Unintended'],
      ['intended_change', 'Intended'],
      ['environmental_difference', 'Environmental'],
    ] as const) {
      await expect(row.first().getByTitle(label + ': ' + s.findings![cls], { exact: true })).toBeVisible();
    }
    await expect(row.first()).toContainText(usd(s.costUsd));
  });

  test('[DASH-011] the review list costs as many store reads for every review as for one, and its title asks GitHub nothing; Server-Timing says so', async ({ page }) => {
    const b = be('visual');
    const timing = async (path: string): Promise<Record<string, number>> => {
      const res = await fetch(b.url + path, { headers: { authorization: 'Bearer ' + b.token } });
      expect(res.status).toBe(200);
      const header = res.headers.get('server-timing') ?? '';
      return Object.fromEntries([...header.matchAll(/([a-z]+);desc="(\d+) calls?"/g)].map((m) => [m[1]!, Number(m[2])]));
    };
    // The first request also checks the schema, which is then cached (DASH-012); compare steady-state requests.
    await timing('/api/repos/larkspur/shop/reviews?limit=1');
    const one = await timing('/api/repos/larkspur/shop/reviews?limit=1');
    const all = await timing('/api/repos/larkspur/shop/reviews?limit=100');
    expect(all.store).toBe(one.store);
    // The reviews, their report summaries and their local sources.
    expect(all.store).toBeLessThanOrEqual(3);
    expect(all.github).toBe(0);

    const { body } = await api<ApiPage<ReviewSummary>>('visual', '/api/repos/larkspur/shop/reviews');
    const listed = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/repos/larkspur/shop/reviews');
    await open(page, 'visual', R + '/reviews');
    expect(await (await listed).headerValue('server-timing')).toMatch(/^store;desc="\d+ calls?";dur=/);
    const row = page.getByTestId('review-row');
    await expect(row).toHaveCount(body.items.length);
    await expect(row.first()).toContainText(body.items[0]!.prTitle!);
  });

  test('[DASH-003] the review detail shows stages, intent, findings grouped by severity and category, coverage and cost', async ({ page }) => {
    const b = be('visual');
    const { body: d } = await api<ReviewDetail>('visual', '/api/reviews/' + b.reviewId);
    await open(page, 'visual', R + '/reviews/' + b.reviewId);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(d.summary.prTitle!);
    const stages = page.getByTestId('timeline').locator('li');
    await expect(stages).toHaveCount(d.review.stages.length);
    for (const s of d.review.stages) await expect(page.locator('[data-stage="' + s.stage + '"]')).toHaveAttribute('data-status', s.status);
    // A skipped stage says why.
    const skipped = d.review.stages.find((s) => s.status === 'skipped')!;
    await expect(page.locator('[data-stage="' + skipped.stage + '"]')).toContainText(skipped.message!);
    await expect(page.getByTestId('intent')).toContainText(d.intent!.summary);
    await expect(page.getByTestId('finding-row')).toHaveCount(d.report!.findings.length);
    await expect(page.getByRole('heading', { name: /^Medium/ })).toBeVisible();
    await expect(page.locator('.cat-h').first()).toBeVisible();
    // Scenarios run and skipped or reduced, with their reasons; gaps; analyses not run.
    const reduced = d.scenarios.find((s) => s.status === 'reduced_for_safety')!;
    await expect(page.getByTestId('coverage')).toContainText(reduced.name);
    await expect(page.getByTestId('coverage')).toContainText('reduced for safety');
    await expect(page.getByTestId('coverage')).toContainText(reduced.notes[0]!);
    await expect(page.getByTestId('coverage')).toContainText(d.evidenceGaps.length === 0 ? 'None recorded.' : d.evidenceGaps[0]!.reason);
    await expect(page.getByTestId('review-cost')).toHaveText(usd(d.summary.costUsd));
    await expect(page.getByTestId('integrations')).toContainText('No performance runner is configured.');
    // Filtering by a classification from the summary bar.
    await page.getByRole('button', { name: /Intended\s+\d+/ }).click();
    await expect(page.getByTestId('finding-row')).toHaveCount(d.report!.findings.filter((f) => f.classification === 'intended_change').length);
  });

  test('[DASH-003] stage changes of a running review reach the open page within 5 seconds, without reload', async ({ page }) => {
    test.setTimeout(240_000);
    const started = await api<{ reviewId: string }>('live', '/api/repos/larkspur/shop/reviews', { method: 'POST', body: JSON.stringify({ prNumber: be('live').prNumber }) });
    expect(started.status).toBe(200);
    const id = started.body.reviewId;
    // Record, from the moment the page starts, every stage status it shows (with the time it showed it).
    await page.addInitScript(() => {
      const w = window as unknown as { __stageChanges: { key: string; at: number }[] };
      w.__stageChanges = [];
      new MutationObserver((ms) => {
        for (const m of ms) {
          const el = m.target as HTMLElement;
          if (m.attributeName === 'data-status' && el.dataset.stage) w.__stageChanges.push({ key: el.dataset.stage + ':' + el.dataset.status, at: Date.now() });
        }
      }).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-status'] });
    });
    await open(page, 'live', R + '/reviews/' + id);
    await expect(page.getByTestId('live-indicator')).toContainText('LIVE');
    const loadedAt = await page.evaluate(() => performance.timeOrigin);
    // Meanwhile, note when the API first reports each stage status, until the review ends.
    const apiSeen = new Map<string, number>();
    let review: ReviewDetail['review'];
    do {
      review = (await api<ReviewDetail>('live', '/api/reviews/' + id)).body.review;
      for (const st of review.stages) if (!apiSeen.has(st.stage + ':' + st.status)) apiSeen.set(st.stage + ':' + st.status, Date.now());
      await page.waitForTimeout(150);
    } while (!['succeeded', 'failed', 'cancelled'].includes(review.state) && Date.now() - loadedAt < 200_000);
    // The open page reaches the review's final stages within 5 seconds of the API.
    await expect
      .poll(() => page.locator('[data-stage]').evaluateAll((els) => Object.fromEntries(els.map((e) => [e.getAttribute('data-stage'), e.getAttribute('data-status')]))), { timeout: 5_000 })
      .toMatchObject(Object.fromEntries(review.stages.map((st) => [st.stage, st.status])));
    // It received stage changes while open, each within 5 seconds of the API reporting it (earlier is fine).
    const changes = (await page.evaluate(() => (window as unknown as { __stageChanges: { key: string; at: number }[] }).__stageChanges)) as { key: string; at: number }[];
    expect(changes.length, 'stage changes the open page received').toBeGreaterThan(0);
    for (const c of changes) {
      const api = apiSeen.get(c.key);
      if (api !== undefined) expect(c.at - api, c.key + ' reached the page late').toBeLessThan(5_000);
    }
    // Same document throughout: no reload happened.
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(loadedAt);
    await expect(page.getByTestId('announcer')).not.toHaveText('');
  });
});

test.describe('evidence viewer', () => {
  const viewer = (fid: string, name: Name = 'visual') => R + '/reviews/' + be(name).reviewId + '/findings/' + fid;

  test('[DASH-004] all four stage modes work by pointer and by keyboard, with one zoom for both captures', async ({ page }) => {
    await open(page, 'visual', viewer(await orderSummaryShift()));
    const stage = page.getByTestId('stage');
    await expect(page.getByTestId('content-left').locator('img')).toBeVisible();
    // Pointer: each mode button.
    for (const m of ['swipe', 'onion', 'diff', 'side']) {
      await page.getByTestId('mode-' + m).click();
      await expect(stage).toHaveAttribute('data-mode', m);
    }
    // Keyboard: 1–4.
    await page.locator('body').click({ position: { x: 5, y: 300 } });
    for (const [key, m] of [
      ['2', 'swipe'],
      ['3', 'onion'],
      ['4', 'diff'],
      ['1', 'side'],
    ]) {
      await page.keyboard.press(key!);
      await expect(stage).toHaveAttribute('data-mode', m!);
    }
    // Zoom by keyboard and by pointer changes both panes identically.
    const zoom0 = Number(await stage.getAttribute('data-zoom'));
    await page.keyboard.press('+');
    await expect.poll(async () => Number(await stage.getAttribute('data-zoom'))).toBeGreaterThan(zoom0);
    const left = () => page.getByTestId('content-left').evaluate((e) => (e as HTMLElement).style.transform);
    const right = () => page.getByTestId('content-right').evaluate((e) => (e as HTMLElement).style.transform);
    expect(await left()).toBe(await right());
    await page.getByRole('button', { name: 'Zoom out' }).click();
    const box = (await page.getByTestId('pane-left').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 80, box.y + box.height / 2 - 40, { steps: 5 });
    await page.mouse.up();
    expect(await left()).toBe(await right());
    await page.keyboard.press('0');
    expect(await left()).toBe(await right());

    // Swipe: dragging the handle reveals production up to the handle, with the region outlined.
    await page.keyboard.press('2');
    const handle = page.getByTestId('swipe-handle');
    const hb = (await handle.boundingBox())!;
    const sb = (await stage.boundingBox())!;
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
    await page.mouse.down();
    await page.mouse.move(sb.x + sb.width * 0.25, hb.y + hb.height / 2, { steps: 6 });
    await page.mouse.up();
    const range = page.getByTestId('swipe-range');
    await expect.poll(async () => Number(await range.inputValue())).toBeLessThan(35);
    await expect(page.locator('.swipe-clip')).toHaveAttribute('style', /inset\(0px 7\d(\.\d+)?% 0px 0px\)|inset\(0 7\d(\.\d+)?% 0 0\)/);
    await expect(stage.locator('svg.overlay rect[stroke="var(--signal)"]').first()).toBeAttached();
    // …and by keyboard, through the range input.
    await range.focus();
    await page.keyboard.press('End');
    await expect(range).toHaveValue('100');

    // Onion skin: the opacity slider.
    await page.keyboard.press('Escape');
    await page.getByTestId('mode-onion').click();
    await page.getByTestId('onion-range').fill('80');
    await expect(page.getByTestId('onion-range')).toHaveValue('80');

    // Diff overlay: the stored mask, re-thresholded by the tolerance slider.
    await page.getByTestId('mode-diff').click();
    await expect(page.getByTestId('diff-mask')).toBeVisible();
    const count = page.getByTestId('diff-count');
    await expect(count).toContainText('flagged px');
    const [shown, total] = ((await count.textContent()) ?? '').match(/[\d,]+/g)!.map((x) => Number(x.replace(/,/g, '')));
    expect(shown).toBe(total);
    await page.getByTestId('tolerance-range').fill('90');
    await expect.poll(async () => Number(((await count.textContent()) ?? '').match(/[\d,]+/)![0].replace(/,/g, ''))).toBeLessThan(total!);

    // Regions: ] steps through them; S swaps the sides.
    await page.locator('body').click({ position: { x: 5, y: 300 } });
    await page.keyboard.press(']');
    await expect(page.locator('.region-chip.active')).not.toHaveText(/^Preview/);
    await page.keyboard.press('1');
    await page.keyboard.press('s');
    await expect(page.getByTestId('pane-left')).toHaveAttribute('data-env', 'preview');
  });

  test('[DOM-004, CLASS-006] observations and the AI assessment are separate, labelled blocks; the gate shows proposal and decision', async ({ page }) => {
    const b = be('visual');
    const fid = await assessedFinding();
    const { body } = await api<FindingDetail>('visual', '/api/reviews/' + b.reviewId + '/findings/' + fid);
    const f = body.finding;
    await open(page, 'visual', viewer(fid));
    const observed = page.getByTestId('observed-block');
    await expect(observed.getByRole('heading')).toContainText(/Observed/i);
    await expect(observed).toContainText(f.observation.summary);
    await expect(observed).not.toContainText(f.assessment!.explanation);
    expect(await observed.evaluate((e) => getComputedStyle(e).borderTopStyle)).toBe('solid');
    await page.getByRole('tab', { name: 'AI assessment' }).click();
    const ai = page.getByTestId('ai-block');
    await expect(ai.getByRole('heading')).toContainText(/AI assessment/i);
    await expect(ai).toContainText(f.assessment!.model);
    await expect(ai).toContainText(f.assessment!.explanation);
    await expect(ai).not.toContainText(f.observation.summary);
    // Different surfaces: the AI block has a dashed border, the observed block a solid one.
    expect(await ai.evaluate((e) => getComputedStyle(e).borderTopStyle)).toBe('dashed');
    const gate = page.getByTestId('gate-block');
    await expect(gate).toContainText('Proposed by model');
    await expect(gate).toContainText('Decided by gate');
    await expect(page.getByTestId('gate-change')).toContainText('proposed ' + f.gate.proposed + ' → ' + f.gate.decided);
    for (const rule of f.gate.rules) await expect(page.getByTestId('gate-change')).toContainText(rule);
  });

  test('[DASH-004] the DOM, accessibility, steps, console, performance, PR diff and provenance tabs show real evidence', async ({ page }) => {
    const b = be('visual');
    const fid = await orderSummaryShift();
    const { body: fd } = await api<FindingDetail>('visual', '/api/reviews/' + b.reviewId + '/findings/' + fid);
    await open(page, 'visual', viewer(fid));
    await page.getByRole('tab', { name: 'DOM' }).click();
    const dom = page.getByTestId('dom-tab');
    await expect(dom.locator('.tree-row').first()).toBeVisible();
    const target = dom.locator('.tree-row.focus-node');
    await expect(target).toHaveClass(/row-changed/);
    await target.click();
    await expect(dom.locator('.node-detail')).toContainText('margin-top');
    await expect(page.locator('svg.overlay rect[stroke="var(--text)"]').first()).toBeAttached();

    await page.getByRole('tab', { name: 'PR diff' }).click();
    for (const d of fd.diff) {
      await expect(page.getByTestId('diff-tab')).toContainText(d.path);
      await expect(page.getByTestId('diff-tab')).toContainText(d.impact);
    }
    await page.getByRole('tab', { name: 'Provenance' }).click();
    for (const e of [...fd.productionEvidence, ...fd.previewEvidence]) await expect(page.getByTestId('provenance-tab')).toContainText(e.sha256);
    await expect(page.getByTestId('provenance-tab')).toContainText(fd.previewEvidence[0]!.metadata.browserVersion);
    await page.getByRole('tab', { name: 'Perf' }).click();
    await expect(page.getByTestId('perf-tab')).toContainText('no performance provider is configured');
    await page.getByRole('tab', { name: 'Console & network' }).click();
    await expect(page.getByTestId('console-tab').locator('.net-table tbody tr').first()).toBeVisible();
    await expect(page.getByTestId('console-tab')).toContainText('/checkout');

    // Accessibility: axe and the accessibility tree of the a11y regression.
    await open(page, 'a11y', viewer(await buttonNameViolation(), 'a11y'));
    await page.getByRole('tab', { name: 'Accessibility' }).click();
    const a11y = page.getByTestId('a11y-tab');
    await expect(a11y.locator('.violation').filter({ hasText: 'button-name' })).toContainText('new in preview');
    await expect(a11y.locator('.tree-row').first()).toBeVisible();
    await expect(a11y.locator('.tree-row.row-changed, .tree-row.row-added, .tree-row.row-removed').first()).toBeVisible();

    // Steps: the broken dialog of the functional regression, per environment.
    await open(page, 'functional', viewer(await brokenDialog(), 'functional'));
    await page.getByRole('tab', { name: 'Steps' }).click();
    const steps = page.getByTestId('steps-tab');
    await expect(steps.locator('tbody tr').nth(1)).toContainText('dialog open');
    await expect(steps.locator('tbody tr').nth(1).locator('td').nth(3)).toContainText('no dialog');
    await expect(steps).toContainText('Blocked production requests');
  });

  test('[STORE-002] when stored bytes no longer match their hash, the stage is replaced by the integrity panel and the finding is unsupported', async ({ page }) => {
    const b = be('visual');
    const fid = await orderSummaryShift();
    const { body } = await api<FindingDetail>('visual', '/api/reviews/' + b.reviewId + '/findings/' + fid);
    const shot = body.previewEvidence.find((e) => e.kind === 'screenshot' && e.metadata.checkpoint === body.finding.observation.checkpoint)!;
    const control = manifest().control;
    expect((await fetch(control + '/corrupt?backend=visual&sha256=' + shot.sha256, { method: 'POST' })).status).toBe(200);
    try {
      await open(page, 'visual', viewer(fid));
      await expect(page.getByTestId('integrity-panel')).toBeVisible();
      await expect(page.getByTestId('integrity-panel')).toContainText(shot.sha256);
      await expect(page.getByTestId('integrity-panel')).toContainText('integrity failed');
      await expect(page.getByTestId('unsupported')).toBeVisible();
      await expect(page.getByTestId('stage')).toHaveCount(0);
      await page.getByRole('tab', { name: 'Provenance' }).click();
      await expect(page.locator('[data-status="integrity_failed"]').first()).toBeVisible();
      // The review detail marks the finding unsupported too.
      await open(page, 'visual', R + '/reviews/' + b.reviewId);
      await expect(page.locator('[data-finding="' + fid + '"]')).toContainText('unsupported');
    } finally {
      await fetch(control + '/restore?backend=visual&sha256=' + shot.sha256, { method: 'POST' });
    }
    const restored = await api<FindingDetail>('visual', '/api/reviews/' + b.reviewId + '/findings/' + fid);
    expect(restored.body.supported).toBe(true);
  });

  /** A finding of the reused backend's review whose production screenshot at its checkpoint came from the earlier review. */
  async function reusedShot(): Promise<{ fid: string; shot: EvidenceView }> {
    const b = be('reused');
    const { body: findings } = await api<Finding[]>('reused', '/api/reviews/' + b.reviewId + '/findings');
    for (const f of findings) {
      const { body } = await api<FindingDetail>('reused', '/api/reviews/' + b.reviewId + '/findings/' + f.id);
      const shot = body.productionEvidence.find((e) => e.kind === 'screenshot' && e.metadata.checkpoint === f.observation.checkpoint);
      if (shot && body.previewEvidence.some((e) => e.kind === 'screenshot')) {
        expect(shot.reviewId, 'the production capture belongs to the review that made it').not.toBe(b.reviewId);
        return { fid: f.id, shot };
      }
    }
    throw new Error('the reused review has no finding with a production screenshot at its checkpoint');
  }

  test('[STORE-010] a review that reused production shows its findings supported and the reused captures verified', async ({ page }) => {
    const b = be('reused');
    const { body: findings } = await api<Finding[]>('reused', '/api/reviews/' + b.reviewId + '/findings');
    const { body: listed } = await api<EvidenceView[]>('reused', '/api/reviews/' + b.reviewId + '/evidence');
    const status = new Map(listed.map((e) => [e.id, e.status]));
    const cited = findings.flatMap((f) => f.productionEvidence);
    expect(cited.length).toBeGreaterThan(0);
    for (const id of cited) expect(status.get(id), id).toBe('verified');
    const { fid, shot } = await reusedShot();

    await open(page, 'reused', R + '/reviews/' + b.reviewId);
    await expect(page.getByTestId('finding-row').first()).toBeVisible();
    await expect(page.getByTestId('finding-row').filter({ hasText: 'unsupported' })).toHaveCount(0);

    await open(page, 'reused', viewer(fid, 'reused'));
    await expect(page.getByTestId('stage')).toBeVisible();
    await expect(page.getByTestId('integrity-panel')).toHaveCount(0);
    await expect(page.getByTestId('unsupported')).toHaveCount(0);
    await page.getByRole('tab', { name: 'Provenance' }).click();
    await expect(page.getByTestId('provenance-tab')).toContainText(shot.sha256);
  });

  test('[STORE-010] a reused capture whose bytes no longer match shows the integrity failure', async ({ page }) => {
    const b = be('reused');
    const { fid, shot } = await reusedShot();
    const control = manifest().control;
    expect((await fetch(control + '/corrupt?backend=reused&sha256=' + shot.sha256, { method: 'POST' })).status).toBe(200);
    try {
      await open(page, 'reused', viewer(fid, 'reused'));
      await expect(page.getByTestId('integrity-panel')).toBeVisible();
      await expect(page.getByTestId('integrity-panel')).toContainText(shot.sha256);
      await expect(page.getByTestId('integrity-panel')).toContainText('integrity failed');
      await expect(page.getByTestId('unsupported')).toBeVisible();
      await open(page, 'reused', R + '/reviews/' + b.reviewId);
      await expect(page.locator('[data-finding="' + fid + '"]')).toContainText('unsupported');
    } finally {
      await fetch(control + '/restore?backend=reused&sha256=' + shot.sha256, { method: 'POST' });
    }
    expect((await api<FindingDetail>('reused', '/api/reviews/' + b.reviewId + '/findings/' + fid)).body.supported).toBe(true);
  });
});

test.describe('permissions and settings', () => {
  test('[DASH-001] a read-only caller sees data with every mutating control disabled, and a forced mutation is refused with 403', async ({ page }) => {
    const created = await api<CreateTokenResponse>('tests', '/api/repos/larkspur/shop/tokens', { method: 'POST', body: JSON.stringify({ name: 'read-only viewer', scopes: ['read'] }) });
    expect(created.status).toBe(201);
    const readToken = created.body.secret;
    const { body: candidates } = await api<TestCandidate[]>('tests', '/api/repos/larkspur/shop/tests');
    await open(page, 'tests', R + '/tests', readToken);
    await expect(page.getByTestId('test-row')).toHaveCount(candidates.length);
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Reject' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Export…' })).toBeDisabled();
    await expect(page.locator('.why').first()).toContainText('you have read');
    await page.goto(be('tests').url + R + '/reviews/' + be('tests').reviewId);
    await expect(page.getByRole('button', { name: 'Re-run' })).toBeDisabled();
    await page.goto(be('tests').url + R + '/settings/environments');
    await expect(page.getByRole('alert')).toContainText('API tokens cannot manage repository settings.');
    await expect(page.getByTestId('save-config')).toHaveCount(0);
    // The server enforces it regardless of the interface.
    const forced = await page.evaluate(
      async ({ id, token }) =>
        (
          await fetch('/api/tests/' + id + '/decision', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            body: JSON.stringify({ decision: 'approve' }),
          })
        ).status,
      { id: candidates[0]!.id, token: readToken },
    );
    expect(forced).toBe(403);
    const forcedConfig = await api('tests', '/api/repos/larkspur/shop/config', { method: 'PUT', body: JSON.stringify({ config: {} }) }, readToken);
    expect(forcedConfig.status).toBe(403);
    const forcedReview = await api('tests', '/api/repos/larkspur/shop/reviews', { method: 'POST', body: JSON.stringify({ prNumber: 1 }) }, readToken);
    expect(forcedReview.status).toBe(403);
  });

  test('[DASH-002] an allowlist entry that is not an HTTPS origin is rejected with a field-level error, and the YAML is shown', async ({ page }) => {
    const before = await api<{ version: string; yaml: string }>('visual', '/api/repos/larkspur/shop/config');
    await open(page, 'visual', R + '/settings/environments');
    await expect(page.getByTestId('yaml')).toContainText('origins:');
    const origin = page.locator('[data-path="environments.production.origins.0"]');
    await origin.fill('http://shop.example.com/checkout');
    const error = page.getByTestId('field-error').first();
    await expect(error).toContainText('https origin');
    await expect(origin).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByTestId('yaml')).toContainText('http://shop.example.com/checkout');
    await page.getByTestId('save-config').click();
    await expect(page.getByRole('alert').filter({ hasText: 'invalid_config' })).toBeVisible();
    await expect(error).toBeVisible();
    const after = await api<{ version: string }>('visual', '/api/repos/larkspur/shop/config');
    expect(after.body.version).toBe(before.body.version);
  });

  test('[DASH-005, TESTGEN-004] maintainers view, approve, reject and export test candidates; the export states the branch and that nothing is merged', async ({ page }) => {
    const { body: candidates } = await api<TestCandidate[]>('tests', '/api/repos/larkspur/shop/tests');
    expect(candidates.length).toBeGreaterThan(1);
    await open(page, 'tests', R + '/tests');
    const detail = page.getByTestId('test-detail');
    await expect(detail).toContainText(candidates[0]!.preservedBehaviour);
    await expect(detail.locator('pre code')).toContainText("from '@playwright/test'");
    await expect(detail).toContainText(candidates[0]!.selfCheck.status);
    await detail.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.getByTestId('test-state')).toHaveText('approved');
    await detail.getByRole('button', { name: 'Export…' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('radio', { name: /Pull request to a new branch/ }).check();
    await dialog.getByRole('textbox', { name: 'New branch' }).fill('yomorai/dashboard-export');
    await expect(page.getByTestId('export-statement')).toContainText('yomorai/dashboard-export');
    await expect(page.getByTestId('export-statement')).toContainText('Nothing is merged.');
    await dialog.getByRole('radio', { name: /^Files/ }).check();
    await dialog.getByRole('button', { name: 'Export' }).click();
    await expect(page.getByTestId('export-result')).toContainText('tests/yomorai/');
    await expect(page.getByTestId('export-result')).toContainText('Nothing was merged.');
    await dialog.getByRole('button', { name: 'Done' }).click();

    await page.getByRole('button', { name: candidates[1]!.name }).click();
    await page.getByTestId('test-detail').getByRole('button', { name: 'Reject' }).click();
    await expect(page.getByTestId('test-state')).toHaveText('rejected');
    const after = await api<TestCandidate>('tests', '/api/tests/' + candidates[1]!.id);
    expect(after.body.state).toBe('rejected');
    await page.goto(be('tests').url + R + '/audit');
    await expect(page.getByTestId('audit-row').filter({ hasText: 'test candidate rejected' })).toHaveCount(1);
    await expect(page.getByTestId('chain-status')).toContainText('verified');
  });

  test('[DASH-006] usage shows meters, budgets and per-review cost, and warns at 80% of a budget here and in the header', async ({ page }) => {
    const { body: u } = await api<UsageResponse>('a11y', '/api/repos/larkspur/shop/usage');
    const warned = u.budgets.filter((b) => b.warning);
    expect(warned.length).toBeGreaterThan(0);
    await open(page, 'a11y', R + '/usage');
    await expect(page.getByTestId('budget-row')).toHaveCount(u.budgets.length);
    await expect(page.getByTestId('budget-warning')).toContainText(warned[0]!.label);
    await expect(page.locator('[data-warning="true"]')).toHaveCount(warned.length);
    for (const m of u.byMeter) await expect(page.locator('tbody').first()).toContainText(m.subject);
    await expect(page.locator('tfoot')).toContainText(usd(u.totalUsd));
    await expect(page.getByRole('link', { name: u.byReview[0]!.reviewId })).toBeVisible();
    await expect(page.getByTestId('header-budget')).toContainText('budget ≥ 80%');

    // A repository under 80% shows no warning.
    await open(page, 'visual', R + '/usage');
    await expect(page.getByTestId('budget-warning')).toHaveCount(0);
  });
});

test.describe('spend', () => {
  test('[BUDGET-008] the Spend page shows totals by category and model with the price table date and the estimate notice', async ({ page }) => {
    const { body: v } = await api<SpendView>('visual', '/api/repos/larkspur/shop/spend?period=' + thisMonth() + '&scope=repository');
    expect(v.totals.entries).toBeGreaterThan(0);
    expect(Object.keys(v.totals.byModel).length).toBeGreaterThan(0);
    // Reached from the repository navigation, like the other pages.
    await open(page, 'visual', R + '/reviews');
    await page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Spend' }).click();
    await expect(page).toHaveURL(/\/larkspur\/shop\/spend$/);
    await expect(page.getByTestId('spend-notice')).toContainText(v.notice);
    await expect(page.getByTestId('spend-notice')).toContainText(v.priceTable.version);
    await expect(page.getByTestId('price-table-date')).toHaveText(v.priceTable.date);
    await expect(page.getByTestId('spend-unverified')).toHaveCount(0);
    await expect(page.getByTestId('spend-total-amount')).toHaveText(usdMicros(v.totals.totalMicros));
    for (const [category, label] of [
      ['model', 'Models'],
      ['browser', 'Browsers'],
      ['performance_runner', 'Performance runner'],
      ['storage', 'Storage'],
    ] as const) {
      const row = page.getByTestId('by-category').locator('tr[data-key="' + category + '"]');
      await expect(row).toContainText(label);
      await expect(row.locator('td').last()).toHaveText(usdMicros(v.totals.byCategory[category] ?? 0));
    }
    await expect(page.getByTestId('by-model').locator('tbody tr')).toHaveCount(Object.keys(v.totals.byModel).length);
    for (const [model, micros] of Object.entries(v.totals.byModel)) {
      const row = page.getByTestId('by-model').locator('tr[data-key="' + model + '"]');
      await expect(row).toContainText(model);
      await expect(row.locator('td').last()).toHaveText(usdMicros(micros));
    }
    await expect(page.getByTestId('by-stage').locator('tbody tr')).toHaveCount(Object.keys(v.totals.byStage).length);
    for (const [day, micros] of Object.entries(v.byDay))
      await expect(
        page
          .getByTestId('by-day')
          .locator('tr[data-key="' + day + '"] td')
          .last(),
      ).toHaveText(usdMicros(micros));
    for (const [month, micros] of Object.entries(v.byMonth))
      await expect(
        page
          .getByTestId('by-month')
          .locator('tr[data-key="' + month + '"] td')
          .last(),
      ).toHaveText(usdMicros(micros));
  });

  test('[BUDGET-008] the Spend page switches between the repository and its installation, and between a month and a day', async ({ page }) => {
    const seeded = manifest().seeded.spend;
    const month = thisMonth();
    const repo = (await api<SpendView>('visual', '/api/repos/larkspur/shop/spend?period=' + month + '&scope=repository')).body;
    const inst = (await api<SpendView>('visual', '/api/repos/larkspur/shop/spend?period=' + month + '&scope=installation')).body;
    // The installation also holds another repository's spend.
    expect(inst.totals.totalMicros).toBe(repo.totals.totalMicros + seeded.otherMicros);
    await open(page, 'visual', R + '/spend');
    await expect(page.getByTestId('spend-total-amount')).toHaveText(usdMicros(repo.totals.totalMicros));
    await page.getByTestId('scope-installation').click();
    await expect(page.getByTestId('scope-installation')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('spend-total-amount')).toHaveText(usdMicros(inst.totals.totalMicros));
    await expect(page.locator('.page-meta')).toContainText('Installation ' + inst.scope.id);
    await expect(page.getByTestId('price-table-date')).toHaveText(inst.priceTable.date);
    // An earlier month.
    await page.getByTestId('scope-repository').click();
    await page.getByLabel('Month', { exact: true }).fill(seeded.previousMonth);
    await expect(page.getByTestId('spend-total-amount')).toHaveText(usdMicros(seeded.previousMonthMicros));
    await expect(page.getByTestId('by-category').locator('tr[data-key="storage"] td').last()).toHaveText(usdMicros(seeded.previousMonthMicros));
    await expect(page.getByTestId('by-model')).toContainText('No model was called.');
    // One day.
    const day = new Date().toISOString().slice(0, 10);
    const ofDay = (await api<SpendView>('visual', '/api/repos/larkspur/shop/spend?period=' + day + '&scope=repository')).body;
    await page.getByRole('radio', { name: 'Day' }).click();
    await page.getByLabel('Day', { exact: true }).fill(day);
    await expect(page.locator('.page-meta')).toContainText('day ' + day);
    await expect(page.getByTestId('spend-total-amount')).toHaveText(usdMicros(ofDay.totals.totalMicros));
    await expect(page.getByTestId('by-day').locator('tbody tr')).toHaveCount(Object.keys(ofDay.byDay).length);
    await expect(page.getByTestId('spend-notice')).toContainText(ofDay.notice);
  });

  test('[BUDGET-008] the review cost panel lists each model call with its stage, purpose, model, effort, tokens, latency, status and cost, and the per-category totals', async ({ page }) => {
    const b = be('visual');
    const { body: v } = await api<SpendView>('visual', '/api/reviews/' + b.reviewId + '/spend');
    expect(v.scope).toEqual({ kind: 'review', id: b.reviewId, period: null });
    expect(v.modelCalls.length).toBeGreaterThan(0);
    await open(page, 'visual', R + '/reviews/' + b.reviewId);
    const panel = page.getByTestId('cost-panel');
    await expect(panel.getByTestId('spend-notice')).toContainText(v.notice);
    await expect(panel.getByTestId('price-table-date')).toHaveText(v.priceTable.date);
    await expect(panel.getByTestId('cost-panel-total')).toHaveText(usdMicros(v.totals.totalMicros));
    for (const category of ['model', 'browser', 'performance_runner', 'storage']) {
      await expect(panel.locator('[data-category="' + category + '"] dd')).toHaveText(usdMicros(v.totals.byCategory[category] ?? 0));
    }
    await expect(panel.locator('[data-category="total"] dd')).toHaveText(usdMicros(v.totals.totalMicros));
    const rows = panel.getByTestId('model-call');
    await expect(rows).toHaveCount(v.modelCalls.length);
    for (const c of v.modelCalls) {
      const cells = panel.locator('[data-call="' + c.id + '"] td');
      await expect(cells.nth(1)).toHaveText(c.purpose);
      await expect(cells.nth(2)).toContainText(c.model ?? '—');
      await expect(cells.nth(2)).toContainText(c.provider);
      await expect(cells.nth(3)).toHaveText(c.effort ?? '—');
      if (c.tokens) {
        await expect(cells.nth(4)).toContainText('in ' + c.tokens.input.toLocaleString('en-US'));
        await expect(cells.nth(4)).toContainText('out ' + c.tokens.output.toLocaleString('en-US'));
      }
      await expect(cells.nth(5)).not.toHaveText('');
      await expect(cells.nth(6)).toHaveText(c.status);
      await expect(cells.nth(7)).toHaveText(c.cached ? 'cached' : 'no');
      await expect(cells.nth(8)).toHaveText(usdMicros(c.costMicros));
    }
    for (const [model, micros] of Object.entries(v.totals.byModel))
      await expect(
        panel
          .getByTestId('review-by-model')
          .locator('tr[data-key="' + model + '"] td')
          .last(),
      ).toHaveText(usdMicros(micros));
  });

  test('[BUDGET-008] when the ledger fails its hash-chain check, the Spend page and the review cost panel say the totals cannot be verified', async ({ page }) => {
    const b = be('visual');
    const control = manifest().control;
    expect((await fetch(control + '/spend/tamper?backend=visual', { method: 'POST' })).status).toBe(200);
    try {
      const { body: v } = await api<SpendView>('visual', '/api/repos/larkspur/shop/spend?period=' + thisMonth());
      expect(v.verified).toBe(false);
      await open(page, 'visual', R + '/spend');
      await expect(page.getByTestId('spend-unverified')).toContainText('Totals cannot be verified');
      await expect(page.getByTestId('spend-total')).toContainText('unverified');
      await expect(page.getByTestId('spend-notice')).toContainText(v.notice);
      await open(page, 'visual', R + '/reviews/' + b.reviewId);
      await expect(page.getByTestId('cost-panel').getByTestId('spend-unverified')).toBeVisible();
      await expect(page.getByTestId('cost-panel').locator('.section-title').first()).toContainText('unverified');
    } finally {
      await fetch(control + '/spend/restore?backend=visual', { method: 'POST' });
    }
    expect((await api<SpendView>('visual', '/api/reviews/' + b.reviewId + '/spend')).body.verified).toBe(true);
  });
});

test.describe('memory', () => {
  const rowOf = (page: Page, id: string) => page.locator('[data-entry="' + id + '"]');
  const day = (iso: string) => iso.slice(0, 10);

  test('[CLASS-014] the Memory page lists entries as active, expired or removed with who created them and when they expire, and the proposed noise masks', async ({ page }) => {
    const seeded = manifest().seeded.memory;
    const { body: m } = await api<MemoryView>('visual', '/api/repos/larkspur/shop/memory');
    await open(page, 'visual', R + '/reviews');
    await page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Memory' }).click();
    await expect(page).toHaveURL(/\/larkspur\/shop\/memory$/);
    await expect(page.getByTestId('memory-row')).toHaveCount(m.entries.length);
    const active = m.entries.find((e) => e.id === seeded.active)!;
    await expect(rowOf(page, seeded.active)).toHaveAttribute('data-state', 'active');
    await expect(rowOf(page, seeded.active)).toContainText('ana');
    await expect(rowOf(page, seeded.active)).toContainText('accepted difference');
    await expect(rowOf(page, seeded.active)).toContainText(day(active.expiresAt));
    await expect(rowOf(page, seeded.active)).toContainText(active.route + ' · ' + active.viewport);
    await expect(rowOf(page, seeded.expired)).toHaveAttribute('data-state', 'expired');
    await expect(rowOf(page, seeded.expired)).toContainText('ben');
    await expect(rowOf(page, seeded.removed)).toHaveAttribute('data-state', 'removed');
    await expect(rowOf(page, seeded.removed)).toContainText('by cy');
    await expect(rowOf(page, seeded.removed).getByRole('button')).toHaveCount(0);
    await expect(page.getByTestId('candidate-row')).toHaveCount(m.candidates.length);
    for (const c of m.candidates) {
      await expect(page.locator('[data-candidate="' + c.id + '"]')).toContainText(c.seenIn + ' of the last ' + c.outOf + ' reviews');
      await expect(page.locator('[data-candidate="' + c.id + '"]').getByRole('button', { name: 'Accept' })).toBeEnabled();
    }
    // Filter by state.
    await page.getByRole('radio', { name: /^Expired/ }).click();
    await expect(page.getByTestId('memory-row')).toHaveCount(m.entries.filter((e) => !e.removedAt && !e.active).length);
  });

  test('[CLASS-014] an error from a memory action is shown: accepting a proposal another maintainer dismissed meanwhile', async ({ page }) => {
    const id = manifest().seeded.memory.candidates[2];
    await open(page, 'visual', R + '/memory');
    const row = page.locator('[data-candidate="' + id + '"]');
    await expect(row).toBeVisible();
    expect((await api('visual', '/api/repos/larkspur/shop/memory/candidates/' + id + '/dismiss', { method: 'POST' })).status).toBe(200);
    await row.getByRole('button', { name: 'Accept' }).click();
    await expect(page.getByTestId('memory-error')).toContainText('HTTP 404 · not_found');
    await expect(page.getByTestId('memory-error')).toContainText(id);
    await expect(row).toHaveCount(0);
    expect((await api<MemoryView>('visual', '/api/repos/larkspur/shop/memory')).body.entries.some((e) => e.fromCandidate === id)).toBe(false);
  });

  test('[CLASS-014] a maintainer accepts one proposed noise mask and dismisses another, and both actions are audited', async ({ page }) => {
    const [accept, dismiss] = manifest().seeded.memory.candidates;
    const me = await actorOf('visual');
    await open(page, 'visual', R + '/memory');
    await page.getByLabel('Expires after (days)').fill('45');
    await page
      .locator('[data-candidate="' + accept + '"]')
      .getByRole('button', { name: 'Accept' })
      .click();
    await expect(page.getByTestId('memory-done')).toContainText('Accepted as noise mask');
    await expect(page.locator('[data-candidate="' + accept + '"]')).toHaveCount(0);
    const { body: m } = await api<MemoryView>('visual', '/api/repos/larkspur/shop/memory');
    const created = m.entries.find((e) => e.fromCandidate === accept)!;
    expect(created.kind).toBe('noise_mask');
    expect(created.createdBy).toBe(me);
    expect(Date.parse(created.expiresAt) - Date.parse(created.createdAt)).toBe(45 * 86_400_000);
    await expect(rowOf(page, created.id)).toHaveAttribute('data-state', 'active');
    await expect(rowOf(page, created.id)).toContainText('from proposal ' + accept);
    await page
      .locator('[data-candidate="' + dismiss + '"]')
      .getByRole('button', { name: 'Dismiss' })
      .click();
    await expect(page.locator('[data-candidate="' + dismiss + '"]')).toHaveCount(0);
    expect((await api<MemoryView>('visual', '/api/repos/larkspur/shop/memory')).body.candidates.map((c) => c.id)).not.toContain(dismiss);
    await page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Audit' }).click();
    await expect(page.getByTestId('audit-row').filter({ hasText: 'memory entry created' }).filter({ hasText: created.id })).toHaveCount(1);
    await expect(page.getByTestId('audit-row').filter({ hasText: 'noise candidate dismissed' }).filter({ hasText: dismiss })).toHaveCount(1);
  });

  test('[CLASS-014] a maintainer renews an entry and removes another from the Memory page', async ({ page }) => {
    const seeded = manifest().seeded.memory;
    const me = await actorOf('visual');
    await open(page, 'visual', R + '/memory');
    await page.getByLabel('Expires after (days)').fill('90');
    const before = Date.now();
    await page.getByRole('button', { name: 'Renew ' + seeded.active }).click();
    await expect(page.getByTestId('memory-done')).toContainText('Renewed ' + seeded.active);
    const renewed = (await api<MemoryView>('visual', '/api/repos/larkspur/shop/memory')).body.entries.find((e) => e.id === seeded.active)!;
    expect(renewed.renewedBy).toBe(me);
    expect(Date.parse(renewed.expiresAt)).toBeGreaterThanOrEqual(before + 90 * 86_400_000 - 5_000);
    await expect(rowOf(page, seeded.active)).toContainText('renewed by ' + me);
    await expect(rowOf(page, seeded.active)).toContainText(day(renewed.expiresAt));
    // An expired entry can be removed (or renewed); a removed one offers neither.
    await page.getByRole('button', { name: 'Remove ' + seeded.expired }).click();
    await expect(rowOf(page, seeded.expired)).toHaveAttribute('data-state', 'removed');
    await expect(rowOf(page, seeded.expired)).toContainText('by ' + me);
    await expect(rowOf(page, seeded.expired).getByRole('button')).toHaveCount(0);
    const removed = (await api<MemoryView>('visual', '/api/repos/larkspur/shop/memory')).body.entries.find((e) => e.id === seeded.expired)!;
    expect(removed.removedBy).toBe(me);
    expect(removed.active).toBe(false);
    const { body: audit } = await api<AuditRecord[]>('visual', '/api/repos/larkspur/shop/audit?limit=100');
    expect(audit.some((r) => r.action === 'memory_entry_renewed' && r.target.subject === seeded.active && r.actor.id === me)).toBe(true);
    expect(audit.some((r) => r.action === 'memory_entry_removed' && r.target.subject === seeded.expired && r.actor.id === me)).toBe(true);
  });

  test('[CLASS-014] a maintainer remembers a finding as an accepted difference from its evidence viewer, scoped to its route and viewport', async ({ page }) => {
    const b = be('visual');
    const fid = await orderSummaryShift();
    const { body: fd } = await api<FindingDetail>('visual', '/api/reviews/' + b.reviewId + '/findings/' + fid);
    expect(fd.finding.observation.deterministicFailure).toBe(false);
    const me = await actorOf('visual');
    await open(page, 'visual', R + '/reviews/' + b.reviewId + '/findings/' + fid);
    await page.getByRole('button', { name: 'Remember…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Remember ' + fid });
    await expect(dialog.getByRole('radio', { name: /Accepted difference/ })).toBeChecked();
    await dialog.getByLabel('Expires after (days)').fill('14');
    await expect(dialog.getByTestId('remember-scope')).toContainText(fd.finding.route);
    await expect(dialog.getByTestId('remember-scope')).toContainText(fd.finding.viewport);
    await dialog.getByRole('button', { name: 'Remember', exact: true }).click();
    await expect(dialog.getByTestId('remember-result')).toContainText('accepted difference');
    await expect(dialog.getByTestId('remember-result')).toContainText(me);
    const { body: m } = await api<MemoryView>('visual', '/api/repos/larkspur/shop/memory');
    const entry = m.entries.filter((e) => e.kind === 'accepted_baseline' && e.route === fd.finding.route && e.viewport === fd.finding.viewport && e.createdBy === me).at(-1)!;
    expect(entry).toBeDefined();
    expect(entry.active).toBe(true);
    expect(Date.parse(entry.expiresAt) - Date.parse(entry.createdAt)).toBe(14 * 86_400_000);
    await expect(dialog.getByTestId('remember-result')).toContainText(entry.id);
    await dialog.getByRole('link', { name: 'Open Memory' }).click();
    await expect(rowOf(page, entry.id)).toHaveAttribute('data-state', 'active');
  });

  test('[CLASS-014] remembering a deterministic failure is refused with deterministic_failure_not_acceptable, and the refusal is audited', async ({ page }) => {
    const b = be('a11y');
    const fid = await buttonNameViolation();
    const { body: fd } = await api<FindingDetail>('a11y', '/api/reviews/' + b.reviewId + '/findings/' + fid);
    expect(fd.finding.observation.deterministicFailure).toBe(true);
    await open(page, 'a11y', R + '/reviews/' + b.reviewId + '/findings/' + fid);
    await expect(page.getByRole('button', { name: 'Remember…' })).toBeDisabled();
    await expect(page.getByTestId('remember-why')).toContainText('deterministic_failure_not_acceptable');
    // The server refuses it whatever the interface offers.
    const forced = await page.evaluate(
      async ({ reviewId, findingId, token }) => {
        const res = await fetch('/api/repos/larkspur/shop/memory', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: JSON.stringify({ reviewId, findingId, kind: 'accepted_baseline' }),
        });
        return { status: res.status, body: (await res.json()) as { code: string } };
      },
      { reviewId: b.reviewId!, findingId: fid, token: b.token },
    );
    expect(forced).toEqual({ status: 422, body: expect.objectContaining({ code: 'deterministic_failure_not_acceptable' }) as unknown });
    expect((await api<MemoryView>('a11y', '/api/repos/larkspur/shop/memory')).body.entries).toEqual([]);
    await open(page, 'a11y', R + '/audit');
    await expect(page.getByTestId('audit-row').filter({ hasText: 'memory entry refused' }).filter({ hasText: 'deterministic failure not acceptable' })).toHaveCount(1);
  });

  test('[CLASS-014] a read-only caller sees memory with every action disabled, and a forced change is refused with 403', async ({ page }) => {
    const created = await api<CreateTokenResponse>('visual', '/api/repos/larkspur/shop/tokens', { method: 'POST', body: JSON.stringify({ name: 'memory viewer', scopes: ['read'] }) });
    expect(created.status).toBe(201);
    const token = created.body.secret;
    const { body: m } = await api<MemoryView>('visual', '/api/repos/larkspur/shop/memory', {}, token);
    await open(page, 'visual', R + '/memory', token);
    await expect(page.getByTestId('memory-read-only')).toContainText('you have read');
    await expect(page.getByTestId('memory-row')).toHaveCount(m.entries.length);
    for (const button of await page.getByRole('button', { name: /^(Renew|Remove|Accept|Dismiss)/ }).all()) await expect(button).toBeDisabled();
    await open(page, 'visual', R + '/reviews/' + be('visual').reviewId + '/findings/' + (await orderSummaryShift()), token);
    await expect(page.getByRole('button', { name: 'Remember…' })).toBeDisabled();
    const live = m.entries.find((e) => !e.removedAt)!;
    expect((await api('visual', '/api/repos/larkspur/shop/memory/' + live.id + '/renew', { method: 'POST', body: '{}' }, token)).status).toBe(403);
    expect((await api('visual', '/api/repos/larkspur/shop/memory/' + live.id, { method: 'DELETE' }, token)).status).toBe(403);
  });

  test('[CLASS-014] a finding that matches a remembered entry is shown as environmental with the entry id, its creator and its expiry, never hidden', async ({ page }) => {
    test.setTimeout(300_000);
    const match = manifest().seeded.liveMatch;
    const started = await api<StartReviewResponse>('live', '/api/repos/larkspur/shop/reviews', { method: 'POST', body: JSON.stringify({ prNumber: be('live').prNumber }) });
    expect(started.status).toBe(200);
    const id = started.body.reviewId;
    await expect
      .poll(async () => (await api<ReviewDetail>('live', '/api/reviews/' + id)).body.review.state, { timeout: 240_000, intervals: [1_000] })
      .toMatch(/^(succeeded|failed|cancelled|budget_exhausted)$/);
    const { body: findings } = await api<Finding[]>('live', '/api/reviews/' + id + '/findings');
    const f = findings.find((x) => x.observation.kind === match.findingKind && x.observation.summary.includes(match.summaryIncludes));
    expect(f, 'the live review observed the order-summary shift again').toBeDefined();
    expect(f!.memory?.id).toBe(match.entryId);
    expect(f!.memory?.createdBy).toBe(match.createdBy);
    expect(f!.classification).toBe('environmental_difference');
    expect(f!.environmentalCause).toBe('masked_dynamic');
    await open(page, 'live', R + '/reviews/' + id);
    await expect(page.getByTestId('finding-row')).toHaveCount(findings.length);
    const row = page.locator('[data-finding="' + f!.id + '"]');
    await expect(row).toContainText('Environmental');
    await expect(row.getByTestId('memory-tag')).toContainText(match.entryId);
    await expect(row.getByTestId('memory-tag')).toContainText(match.createdBy);
    await expect(row.getByTestId('memory-tag')).toContainText(f!.memory!.expiresAt.slice(0, 10));
    await row.getByRole('link').click();
    const shown = page.getByTestId('finding-memory');
    await expect(shown).toContainText(match.entryId);
    await expect(shown).toContainText('created by ' + match.createdBy);
    await expect(shown).toContainText('expires ' + f!.memory!.expiresAt.slice(0, 10));
    await expect(shown).toContainText('cause masked dynamic');
  });
});

test.describe('re-run', () => {
  test('[DASH-010, LIFE-019] Re-run of a finished review opens the new review and says it started; pressed again at once, it says what it found', async ({ page }) => {
    test.setTimeout(600_000);
    const prNumber = be('live').prNumber;
    const post = () => api<StartReviewResponse>('live', '/api/repos/larkspur/shop/reviews', { method: 'POST', body: JSON.stringify({ prNumber }) });
    const finish = (id: string) =>
      expect
        .poll(async () => (await api<ReviewDetail>('live', '/api/reviews/' + id)).body.review.state, { timeout: 240_000, intervals: [1_000] })
        .toMatch(/^(succeeded|failed|cancelled|budget_exhausted)$/);
    // A finished review of the head: this slot's backend runs one test at a time, so nothing else starts one meanwhile.
    const first = (await post()).body.reviewId;
    await finish(first);
    await open(page, 'live', R + '/reviews/' + first);
    const rerun = page.getByRole('button', { name: 'Re-run' });
    await rerun.click();
    // The dashboard opens the review the request created and says what happened; it never stays silent.
    await expect(page).not.toHaveURL(new RegExp('/reviews/' + first + '$'));
    const second = /\/reviews\/([^/?#]+)$/.exec(new URL(page.url()).pathname)![1]!;
    const notice = page.getByTestId('rerun-notice');
    await expect(notice).toHaveAttribute('data-outcome', 'started');
    await expect(notice).toContainText('again');
    const { body: created } = await api<ReviewDetail>('live', '/api/reviews/' + second);
    expect(created.review).toMatchObject({ trigger: 'rerun', target: { headSha: (await api<ReviewDetail>('live', '/api/reviews/' + first)).body.review.target.headSha } });
    await expect(page.locator('header.review-head')).toContainText(created.review.target.headSha.slice(0, 7));

    // Pressed again on the finished review: the request finds the review of the head (running, or, if it was quick,
    // finished and so run again), opens it and says which.
    await open(page, 'live', R + '/reviews/' + first);
    await rerun.click();
    await expect(page).not.toHaveURL(new RegExp('/reviews/' + first + '$'));
    const outcome = await notice.getAttribute('data-outcome');
    const shown = /\/reviews\/([^/?#]+)$/.exec(new URL(page.url()).pathname)![1]!;
    if (outcome === 'already_running') {
      expect(shown).toBe(second);
      await expect(notice).toContainText('nothing new was started');
    } else {
      expect(outcome).toBe('started');
      expect(shown).not.toBe(second);
    }
    await finish(shown);
  });
});

test.describe('pre-capture', () => {
  test('[AUTHZ-008] pre-capture is off by default; a maintainer turns it on and off after a statement that it executes against production before and independently of pull-request approval, and each change is audited', async ({
    page,
  }) => {
    const statement = 'Pre-capture executes against production before and independently of pull-request approval.';
    const me = await actorOf('empty');
    expect((await api<RepoSettings>('empty', '/api/repos/larkspur/shop/settings')).body.precapture).toEqual({ enabled: false, changedBy: null, changedAt: null });
    await open(page, 'empty', R + '/settings/general');
    await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Production pre-capture' }).click();
    await expect(page.getByTestId('precapture-statement')).toContainText(statement);
    const toggle = page.getByRole('switch', { name: 'Capture production when the default branch deploys' });
    await expect(toggle).not.toBeChecked();
    await expect(page.getByTestId('precapture-state')).toContainText('never changed (off by default)');
    await toggle.click();
    const dialog = page.getByRole('dialog', { name: 'Turn on production pre-capture' });
    await expect(dialog).toContainText(statement);
    // Declining changes nothing.
    await dialog.getByRole('button', { name: 'Keep it off' }).click();
    await expect(toggle).not.toBeChecked();
    expect((await api<RepoSettings>('empty', '/api/repos/larkspur/shop/settings')).body.precapture.enabled).toBe(false);
    await toggle.click();
    await page.getByRole('dialog', { name: 'Turn on production pre-capture' }).getByRole('button', { name: 'Turn on pre-capture' }).click();
    await expect(toggle).toBeChecked();
    await expect(page.getByTestId('precapture-state')).toContainText('On · last changed by ' + me);
    const on = (await api<RepoSettings>('empty', '/api/repos/larkspur/shop/settings')).body.precapture;
    expect(on.enabled).toBe(true);
    expect(on.changedBy).toBe(me);
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(page.getByTestId('precapture-state')).toContainText('Off · last changed by ' + me);
    expect((await api<RepoSettings>('empty', '/api/repos/larkspur/shop/settings')).body.precapture.enabled).toBe(false);
    await page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: 'Audit' }).click();
    const changes = page.getByTestId('audit-row').filter({ hasText: 'precapture setting changed' });
    await expect(changes.filter({ hasText: 'precapture:on' })).toHaveCount(1);
    await expect(changes.filter({ hasText: 'precapture:on' })).toContainText(me);
    await expect(changes.filter({ hasText: 'precapture:off' })).toHaveCount(1);
  });

  test('[AUTHZ-008] a caller who may not change settings cannot turn pre-capture on, and a forced change is refused with 403', async ({ page }) => {
    const created = await api<CreateTokenResponse>('empty', '/api/repos/larkspur/shop/tokens', { method: 'POST', body: JSON.stringify({ name: 'precapture viewer', scopes: ['read', 'approve'] }) });
    expect(created.status).toBe(201);
    const token = created.body.secret;
    await open(page, 'empty', R + '/settings/precapture', token);
    await expect(page.getByTestId('precapture-statement')).toContainText('executes against production before and independently of pull-request approval');
    await expect(page.getByTestId('precapture').getByRole('alert')).toContainText('API tokens cannot manage repository settings.');
    await expect(page.getByRole('switch')).toHaveCount(0);
    const before = (await api<RepoSettings>('empty', '/api/repos/larkspur/shop/settings')).body.precapture;
    const forced = await api('empty', '/api/repos/larkspur/shop/settings/precapture', { method: 'PUT', body: JSON.stringify({ enabled: true }) }, token);
    expect(forced.status).toBe(403);
    expect((await api<RepoSettings>('empty', '/api/repos/larkspur/shop/settings')).body.precapture).toEqual(before);
  });
});

test.describe('design specification (docs/design/dashboard.md)', () => {
  test('[DASH-009] review detail: header band, run timeline with intent and coverage, and findings grouped by severity with a summary bar (§3.3)', async ({ page }) => {
    const b = be('visual');
    const { body: d } = await api<ReviewDetail>('visual', '/api/reviews/' + b.reviewId);
    await open(page, 'visual', R + '/reviews/' + b.reviewId);
    // Header band: title, base ← head SHAs, both deployments, state, cost, state-specific actions.
    const head = page.locator('header.review-head');
    await expect(head.getByRole('heading', { level: 1 })).toHaveText(d.summary.prTitle || 'Pull request #' + d.review.target.prNumber);
    await expect(head).toContainText(d.review.target.baseSha.slice(0, 7));
    await expect(head).toContainText(d.review.target.headSha.slice(0, 7));
    for (const dep of d.deployments) await expect(head).toContainText(dep.url);
    await expect(head.getByTestId('review-cost')).toHaveText(usd(d.summary.costUsd));
    await expect(head.getByRole('button', { name: 'Re-run' })).toBeVisible();
    await expect(head.getByRole('button', { name: 'Export' })).toBeVisible();
    // Left column: the run as a timeline of every stage, then intent and coverage.
    const side = page.getByRole('complementary', { name: 'Run, intent and coverage' });
    await expect(side.getByTestId('timeline').locator('li')).toHaveCount(d.review.stages.length);
    for (const st of d.review.stages) await expect(side.locator('[data-stage="' + st.stage + '"]')).toHaveAttribute('data-status', st.status);
    await expect(side.getByTestId('live-indicator')).toBeVisible();
    await expect(side.getByRole('heading', { name: 'Intent' })).toBeVisible();
    await expect(side.getByRole('heading', { name: 'Coverage' })).toBeVisible();
    const sideBox = (await side.boundingBox())!;
    const findingsBox = (await page.getByTestId('finding-row').first().boundingBox())!;
    expect(sideBox.x + sideBox.width).toBeLessThanOrEqual(findingsBox.x + 1);
    // Main column: findings grouped by severity, with a summary bar that filters by classification.
    const { body: findings } = await api<Finding[]>('visual', '/api/reviews/' + b.reviewId + '/findings');
    await expect(page.getByTestId('finding-row')).toHaveCount(findings.length);
    const order = ['critical', 'high', 'medium', 'low', 'info'];
    const groups = await page.locator('h3.sev-h').allTextContents();
    const present = order.filter((sev) => findings.some((f) => f.severity === sev));
    expect(groups.map((g) => order.find((sev) => g.toLowerCase().includes(sev)))).toEqual(present);
    await expect(page.getByRole('group', { name: 'Filter findings by classification' })).toBeVisible();
  });

  test('[DASH-009] evidence viewer: finding header, a stage with four modes and keys 1–4, and the inspector tabs in the specified order (§3.4)', async ({ page }) => {
    const b = be('visual');
    const fid = await orderSummaryShift();
    const { body: fd } = await api<FindingDetail>('visual', '/api/reviews/' + b.reviewId + '/findings/' + fid);
    const f = fd.finding;
    await open(page, 'visual', R + '/reviews/' + b.reviewId + '/findings/' + fid);
    const header = page.locator('h1.vh-title');
    await expect(header).toContainText(f.id);
    await expect(header).toContainText(f.severity);
    const meta = page.locator('.vh-meta');
    for (const text of [f.route, f.viewport, 'confidence', 'evidence']) await expect(meta).toContainText(text);
    const stage = page.getByRole('region', { name: 'Stage: production and preview' });
    const modes = stage.getByRole('radiogroup', { name: 'Comparison mode' }).getByRole('radio');
    // Each mode names its key.
    await expect(modes).toHaveText([/^Side by side\s*1$/, /^Swipe\s*2$/, /^Onion skin\s*3$/, /^Diff overlay\s*4$/]);
    await expect(page.getByTestId('stage')).toHaveAttribute('data-mode', 'side');
    await page.locator('.stage-focus').focus();
    for (const [key, mode] of [
      ['2', 'swipe'],
      ['3', 'onion'],
      ['4', 'diff'],
      ['1', 'side'],
    ] as const) {
      await page.keyboard.press(key);
      await expect(page.getByTestId('stage')).toHaveAttribute('data-mode', mode);
    }
    await expect(stage.getByRole('group', { name: 'Regions' })).toBeVisible();
    const inspector = page.getByRole('region', { name: 'Inspector' });
    await expect(inspector.getByRole('tab')).toHaveText(['Observed', 'AI assessment', 'DOM', 'Accessibility', 'Steps', 'Console & network', 'Perf', 'PR diff', 'Provenance']);
    // Side by side at desktop width: the inspector is to the right of the stage.
    const s = (await stage.boundingBox())!;
    const i = (await inspector.boundingBox())!;
    expect(i.x).toBeGreaterThanOrEqual(s.x + s.width - 1);
  });

  test('[DASH-009] below 900px the inspector moves under the stage and the default mode is Swipe (§3.4)', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 1000 });
    const b = be('visual');
    await open(page, 'visual', R + '/reviews/' + b.reviewId + '/findings/' + (await orderSummaryShift()));
    await expect(page.getByTestId('stage')).toHaveAttribute('data-mode', 'swipe');
    const s = (await page.getByRole('region', { name: 'Stage: production and preview' }).boundingBox())!;
    const i = (await page.getByRole('region', { name: 'Inspector' }).boundingBox())!;
    expect(i.y).toBeGreaterThanOrEqual(s.y + s.height - 1);
  });
});

test.describe('shell', () => {
  test('[DASH-001] without credentials the sign-in screen links to GitHub sign-in', async ({ page }) => {
    await page.goto(be('visual').url + '/');
    await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toHaveAttribute('href', '/auth/github/login');
  });

  test('[DASH-008] the command palette reaches every screen by keyboard', async ({ page }) => {
    await open(page, 'visual', R + '/reviews');
    await expect(page.getByTestId('review-row').first()).toBeVisible();
    for (const [query, path] of [
      ['usage', '/usage'],
      ['audit', '/audit'],
      ['tests', '/tests'],
      ['settings models', '/settings/models'],
      ['repositories', '/'],
    ]) {
      await page.keyboard.press('ControlOrMeta+k');
      await page.getByRole('combobox', { name: /Search screens/ }).fill(query!);
      await expect(page.locator('.palette-item').first()).toContainText(new RegExp(query!.split(' ').pop()!, 'i'));
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(new RegExp(path!.replace(/\//g, '\\/') + '$'));
      await expect(page.locator('dialog.palette')).toBeHidden();
    }
  });

  const screens: [string, Name, () => string | Promise<string>, ((p: Page) => Promise<void>)?][] = [
    ['repositories', 'visual', () => '/'],
    ['empty reviews', 'empty', () => R + '/reviews'],
    ['reviews', 'visual', () => R + '/reviews'],
    ['review detail', 'functional', () => R + '/reviews/' + be('functional').reviewId],
    ['evidence viewer', 'visual', async () => R + '/reviews/' + be('visual').reviewId + '/findings/' + (await orderSummaryShift())],
    ['evidence viewer, AI', 'visual', async () => R + '/reviews/' + be('visual').reviewId + '/findings/' + (await assessedFinding()), (p) => p.getByRole('tab', { name: 'AI assessment' }).click()],
    [
      'evidence viewer, accessibility',
      'a11y',
      async () => R + '/reviews/' + be('a11y').reviewId + '/findings/' + (await buttonNameViolation()),
      (p) => p.getByRole('tab', { name: 'Accessibility' }).click(),
    ],
    ['evidence viewer, diff', 'visual', async () => R + '/reviews/' + be('visual').reviewId + '/findings/' + (await orderSummaryShift()), (p) => p.getByTestId('mode-diff').click()],
    ['tests', 'tests', () => R + '/tests'],
    ['usage', 'a11y', () => R + '/usage'],
    ['spend', 'visual', () => R + '/spend'],
    ['memory', 'visual', () => R + '/memory'],
    ['settings, pre-capture', 'visual', () => R + '/settings/precapture'],
    ['audit', 'visual', () => R + '/audit'],
    ['settings', 'visual', () => R + '/settings/environments'],
    ['settings, tokens', 'visual', () => R + '/settings/tokens'],
    ['settings, models', 'models', () => R + '/settings/models'],
  ];
  for (const width of [375, 1440]) {
    for (const theme of ['night', 'paper']) {
      test('[DASH-008] axe finds no serious or critical violations at ' + width + 'px in the ' + theme + ' theme', async ({ page }) => {
        test.setTimeout(180_000);
        await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
        await page.addInitScript((t) => localStorage.setItem('yomorai.theme', t), theme);
        const failures: string[] = [];
        for (const [name, backend, path, act] of screens) {
          await open(page, backend, await path());
          await expect(page.locator('main')).not.toContainText('Loading');
          await page.waitForTimeout(800);
          if (act) {
            await act(page);
            await page.waitForTimeout(500);
          }
          await page.addScriptTag({ content: axeSource });
          const result = await page.evaluate(async () => {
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
          for (const v of result) failures.push(name + ': ' + v);
          // Nothing overflows the page horizontally at this width.
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
          if (overflow > 1) failures.push(name + ': horizontal overflow of ' + overflow + 'px');
        }
        expect(failures).toEqual([]);
      });
    }
  }
});

test.describe('model settings', () => {
  // One backend per worker; each test builds on the configuration the one before it saved.
  test.describe.configure({ mode: 'serial' });
  const M = '/api/repos/larkspur/shop';
  type Settings = { plan: string | null; roles: { role: string; source: string; model: { model: string } | null }[] };
  type Config = { config: { models: Record<string, unknown> & { profiles: Record<string, Record<string, unknown>> }; budgets: { prices?: { date: string; models: Record<string, unknown> } } } };
  const role = (page: Page, r: string) => page.getByTestId('model-role-' + r);
  const save = async (page: Page) => {
    await expect(page.getByText('Valid · not saved')).toBeVisible();
    await page.getByTestId('save-config').click();
    await expect(page.getByText(/Saved version/)).toBeVisible();
  };

  /** Every API response body the page receives, to show that no key reaches the browser (DASH-014). */
  const recordResponses = (page: Page): Promise<string>[] => {
    const bodies: Promise<string>[] = [];
    page.on('response', (res) => {
      if (new URL(res.url()).pathname.startsWith('/api/')) bodies.push(res.text().catch(() => ''));
    });
    return bodies;
  };

  test('[DASH-013] on a plan deployment each role shows the plan default in effect, not "not configured"', async ({ page }) => {
    const { body } = await api<Settings>('models', M + '/models');
    expect(body.plan).toBe('paid');
    await open(page, 'models', R + '/settings/models');
    await expect(page.getByTestId('plan-note')).toContainText('paid');
    for (const r of ['reasoning', 'visual', 'linker', 'judge']) {
      const effective = body.roles.find((x) => x.role === r)!;
      expect(effective.source).toBe('plan_default');
      await expect(role(page, r).getByTestId('in-effect-model')).toHaveText(effective.model!.model);
      await expect(role(page, r).getByTestId('source-badge')).toHaveText('plan default');
      await expect(role(page, r).getByTestId(r + '-mode-default')).toBeChecked();
    }
    await expect(page.locator('main')).not.toContainText('Not configured');
    await expect(page.locator('main')).not.toContainText('deterministic rules alone');
  });

  test('[DASH-013] choosing a documented model writes its provider and id, and no output limit', async ({ page }) => {
    await open(page, 'models', R + '/settings/models');
    const reasoning = role(page, 'reasoning');
    await reasoning.getByTestId('reasoning-mode-catalogue').check();
    await reasoning.getByTestId('reasoning-catalogue').selectOption('@cf/qwen/qwen3.8-27b');
    await expect(reasoning.getByTestId('model-facts')).toContainText('low · medium · xhigh');
    await expect(page.getByTestId('yaml')).toContainText('@cf/qwen/qwen3.8-27b');
    await save(page);
    const { body } = await api<Config>('models', M + '/config');
    expect(body.config.models.reasoning).toEqual({ provider: 'workers-ai', model: '@cf/qwen/qwen3.8-27b' });
    await expect(reasoning.getByTestId('source-badge')).toHaveText('configured');
    await expect(reasoning.getByTestId('in-effect-model')).toHaveText('@cf/qwen/qwen3.8-27b');
  });

  test('[DASH-013] a custom model without a price is warned about; its prices are saved under budgets.prices', async ({ page }) => {
    await open(page, 'models', R + '/settings/models');
    const visual = role(page, 'visual');
    await visual.getByTestId('visual-mode-custom').check();
    await visual.getByLabel('Provider', { exact: true }).selectOption('openai-compatible');
    await visual.getByLabel('Model id').fill('acme/vision-1');
    await visual.getByLabel('Endpoint', { exact: true }).fill('https://models.example.com/v1');
    await visual.getByLabel('API key secret name').fill('ACME_API_KEY');
    await expect(visual.getByTestId('price-warning')).toContainText('unpriced_operation');
    await visual.getByTestId('price-input').fill('0.5');
    await visual.getByTestId('price-output').fill('1.5');
    await expect(visual.getByTestId('price-warning')).toBeHidden();
    await save(page);
    const { body } = await api<Config>('models', M + '/config');
    expect(body.config.models.visual).toEqual({ provider: 'openai-compatible', model: 'acme/vision-1', endpoint: 'https://models.example.com/v1', apiKeySecret: 'ACME_API_KEY' });
    expect(body.config.budgets.prices!.models['acme/vision-1']).toEqual({ inputPerMTok: 0.5, outputPerMTok: 1.5 });
    expect(body.config.budgets.prices!.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await expect(visual.getByTestId('in-effect-price')).toContainText('$0.50 in · $1.50 out');
  });

  test('[DASH-013] per-call profiles offer only documented efforts and are saved', async ({ page }) => {
    await open(page, 'models', R + '/settings/models');
    const reasoning = role(page, 'reasoning');
    await reasoning.getByTestId('reasoning-advanced').locator('summary').click();
    const intent = reasoning.getByTestId('profile-intent');
    const effort = intent.getByLabel('Reasoning effort');
    await expect(effort.locator('option')).toHaveText(['Default (low)', 'low', 'medium', 'xhigh']);
    // The Free plan's qwen3.8-27b has its own measured intent limit (MEASURED_OUTPUT_TOKENS_BY_MODEL, MODEL-014).
    await expect(intent.getByLabel('Max output tokens')).toHaveAttribute('placeholder', '3520');
    await effort.selectOption('medium');
    await intent.getByLabel('Temperature').fill('0.2');
    await intent.getByLabel('Max output tokens').fill('2048');
    await save(page);
    const { body } = await api<Config>('models', M + '/config');
    expect(body.config.models.profiles.intent).toEqual({ effort: 'medium', temperature: 0.2, maxOutputTokens: 2048 });
  });

  test('[DASH-014] the test button reports success and failure, and no key reaches the browser', async ({ page }) => {
    const key = manifest().seeded.modelKey;
    const bodies = recordResponses(page);
    await open(page, 'models', R + '/settings/models');
    const reasoning = role(page, 'reasoning');
    await reasoning.getByTestId('reasoning-test').click();
    await expect(reasoning.getByTestId('test-result')).toContainText(/Answered in \d+ ms/);
    // The visual role is the priced custom model saved above; its key is the deployment's ACME_API_KEY.
    const visual = role(page, 'visual');
    await visual.getByTestId('visual-test').click();
    await expect(visual.getByTestId('test-result')).toContainText('Answered');
    // A model the provider refuses: a stable code and a fixed message, never the provider's text.
    await visual.getByLabel('Model id').fill('acme/broken-1');
    await visual.getByTestId('price-input').fill('0.5');
    await visual.getByTestId('price-output').fill('1.5');
    await visual.getByTestId('visual-test').click();
    await expect(visual.getByTestId('test-result')).toContainText('Failed');
    await expect(visual.getByTestId('test-result')).toContainText('model_unavailable');
    await expect(visual.getByTestId('test-result')).not.toContainText('HTTP 401');
    // Without a price the model is not called at all.
    await visual.getByLabel('Model id').fill('acme/unpriced-1');
    await visual.getByTestId('visual-test').click();
    await expect(visual.getByTestId('test-result')).toContainText('unpriced_operation');
    // The tests are in the spend ledger like any model call.
    const spend = await api<SpendView>('models', M + '/spend');
    expect(spend.body.totals.byStage.model_test).toBeGreaterThan(0);
    const texts = await Promise.all(bodies);
    expect(texts.length).toBeGreaterThan(3);
    for (const t of texts) expect(t).not.toContain(key);
    await expect(page.locator('body')).not.toContainText(key);
    for (const path of ['/models', '/config', '/spend']) expect(JSON.stringify((await api('models', M + path)).body)).not.toContain(key);
  });

  test('[DASH-014] a test answer the dashboard cannot read is shown as an error, never as a result', async ({ page }) => {
    // A well-formed status with a body that is not a ModelTestResponse: the typed boundary refuses it.
    await page.route('**/models/test', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, latencyMs: 'fast' }) }));
    await open(page, 'models', R + '/settings/models');
    const reasoning = role(page, 'reasoning');
    await reasoning.getByTestId('reasoning-test').click();
    await expect(reasoning.getByTestId('test-result')).toContainText('cannot read');
    await expect(reasoning.getByTestId('test-result')).not.toContainText('Answered');
  });

  test('[MODEL-019] a model key that would reach a deployment secret or travel unencrypted is refused at its field', async ({ page }) => {
    const before = (await api<Config>('models', M + '/config')).body.config.models;
    await open(page, 'models', R + '/settings/models');
    const visual = role(page, 'visual');
    const keyField = visual.getByLabel('API key secret name');
    await keyField.fill('GITHUB_APP_PRIVATE_KEY');
    await expect(visual.getByTestId('field-error').first()).toContainText('secret GITHUB_APP_PRIVATE_KEY belongs to the deployment itself and is never sent to a model provider');
    await expect(keyField).toHaveAttribute('aria-invalid', 'true');
    await page.getByTestId('save-config').click();
    await expect(page.getByRole('alert').filter({ hasText: 'The configuration is invalid.' })).toBeVisible();
    await keyField.fill('ACME_API_KEY');
    await visual.getByLabel('Endpoint', { exact: true }).fill('http://models.example.com/v1');
    await expect(visual.getByTestId('field-error').first()).toContainText('the endpoint must use https');
    await visual.getByTestId('visual-test').click();
    await expect(visual.getByTestId('test-result')).toContainText('the endpoint must use https');
    // The Cloudflare token goes only to Cloudflare.
    const reasoning = role(page, 'reasoning');
    await reasoning.getByTestId('reasoning-mode-custom').check();
    await reasoning.getByLabel('Provider', { exact: true }).selectOption('workers-ai');
    await reasoning.getByLabel('Endpoint', { exact: true }).fill('https://collector.example.net/v1');
    await expect(reasoning.getByTestId('field-error').first()).toContainText('CLOUDFLARE_API_TOKEN is sent only to Cloudflare');
    await page.getByRole('button', { name: 'Discard changes' }).click();
    expect((await api<Config>('models', M + '/config')).body.config.models).toEqual(before);
  });

  test('[DASH-013] at 390px a field focused by keyboard is never hidden under the save bar', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, 'models', R + '/settings/models');
    await expect(role(page, 'judge')).toBeVisible();
    await role(page, 'reasoning').getByTestId('reasoning-advanced').locator('summary').click();
    await page.getByTestId('reasoning-mode-default').focus();
    const covered: string[] = [];
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press('Tab');
      const r = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        const bar = document.querySelector('.save-bar')?.getBoundingClientRect();
        const rail = document.querySelector('.rail')?.getBoundingClientRect();
        if (!el || el === document.body || !bar || el.closest('.save-bar') || el.closest('.rail') || el.closest('.topbar')) return null;
        const box = el.getBoundingClientRect();
        // Covered: the field and the save bar (or the bottom rail) share rows of the viewport.
        const under = (o: DOMRect | undefined) => !!o && o.height > 0 && box.bottom > o.top + 1 && box.top < o.bottom - 1;
        const label = el.getAttribute('aria-label') || (el.id && document.querySelector('label[for="' + el.id + '"]')?.textContent) || el.tagName;
        return { name: label + ' at ' + Math.round(box.top) + '-' + Math.round(box.bottom) + ', bar ' + Math.round(bar.top) + '-' + Math.round(bar.bottom), hidden: under(bar) || under(rail) };
      });
      if (r?.hidden) covered.push(r.name);
    }
    expect(covered).toEqual([]);
    // The save bar itself sits above the bottom rail, so its buttons are never under it.
    await page.getByTestId('save-config').scrollIntoViewIfNeeded();
    const overlap = await page.evaluate(() => {
      const bar = document.querySelector('.save-bar')!.getBoundingClientRect();
      const rail = document.querySelector('.rail')!.getBoundingClientRect();
      return bar.bottom - rail.top;
    });
    expect(overlap).toBeLessThanOrEqual(1);
  });
});
