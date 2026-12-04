/**
 * CLASS-009, CLASS-010, CLASS-022: what a navigation scenario sees on the page it opens, when that page is not
 * rendered the same way twice. A scenario starts on /terms and clicks back to the home page; its differences are
 * on /. Where production also differs from itself the difference is noise (`self_variance`); where production is
 * stable but the two environments were served different versions of a third-party style sheet or font, it is put
 * down to that (`third_party_resource`) where it is text set in a font that file serves; anything else is still
 * reported as a difference of the pull request.
 */
import { describe, expect, it } from 'vitest';
import { encodePng } from '@yomorai/analysis-visual';
import { ManualClock, SequentialIds, type BrowserProvider, type ExecutionRequest, type ExecutionResult } from '@yomorai/core';
import type { DomNode, DomSnapshot, PullRequestInfo, ResourceTiming, ReviewReport, ThirdPartyResource } from '@yomorai/schemas';
import { createLocalEngine } from '../../packages/adapters-node/src/local.ts';
import { configWith } from './scripted-review.ts';

const SIZE = 64;
type Rgb = readonly [number, number, number];
/** A grey page with an 8 px band (a line of text) at y 8 in `band` colour. */
const page = (band: Rgb) => {
  const data = new Uint8Array(SIZE * SIZE * 4).fill(200);
  for (let y = 8; y < 16; y++)
    for (let x = 0; x < SIZE; x++) {
      const i = (y * SIZE + x) * 4;
      data.set([...band, 255], i);
    }
  return encodePng({ width: SIZE, height: SIZE, data });
};
const GREY: Rgb = [200, 200, 200];
const node = (id: number, parent: number | null, tag: string, extra: Partial<DomNode> = {}): DomNode => ({
  id,
  parent,
  depth: parent === null ? 0 : 1,
  tag,
  attrs: {},
  text: '',
  box: { x: 0, y: 8, width: SIZE, height: 8 },
  visible: true,
  interactive: false,
  role: null,
  name: null,
  styles: {},
  path: 'body/' + tag + '[' + id + ']',
  ...extra,
});
const FONT_CSS = 'https://fonts.example-cdn.com/css2?family=Display&key=abc123';
/** The hosted font style sheet: it serves the family `Display` the page's text is set in. */
const font = (sha: string): ThirdPartyResource => ({ url: FONT_CSS, kind: 'stylesheet', sha256: sha.repeat(64), families: ['display'] });
/** A chat widget's style sheet: not font faces only, so it serves no family. */
const WIDGET_CSS = 'https://widgets.example-chat.com/widget.css';
const widget = (sha: string): ThirdPartyResource => ({ url: WIDGET_CSS, kind: 'stylesheet', sha256: sha.repeat(64) });

/**
 * Every capture shows the same home page, except the navigation scenario's, whose band is drawn per capture:
 * production pass 1, production pass 2 and preview. `fonts` gives each capture's third-party style sheets.
 */
function browser(
  bands: { production: Rgb; second: Rgb; preview: Rgb },
  fonts: { production: ThirdPartyResource[]; preview: ThirdPartyResource[] } = { production: [], preview: [] },
  over: { band?: 'text' | 'picture'; dropped?: NonNullable<ResourceTiming['thirdPartyDropped']> } = {},
) {
  const executions: ExecutionRequest[] = [];
  const provider: BrowserProvider = {
    name: 'scripted',
    async execute(req: ExecutionRequest): Promise<ExecutionResult> {
      executions.push(req);
      const nav = req.scenario.id.includes('back-home');
      const band = !nav ? GREY : req.environment === 'preview' ? bands.preview : req.capture === 'variance' ? bands.second : bands.production;
      const dom: DomSnapshot = {
        // The link led back to the home page.
        url: req.baseUrl + '/',
        title: 'Shop',
        viewport: { width: SIZE, height: SIZE },
        document: { width: SIZE, height: SIZE },
        // The band is a line of text set in the hosted font, or (`picture`) a banner image with nothing written on it.
        nodes: [
          node(0, null, 'body', { box: { x: 0, y: 0, width: SIZE, height: SIZE }, path: 'body' }),
          over.band === 'picture' ? node(1, 0, 'div', { attrs: { class: 'banner' } }) : node(1, 0, 'p', { text: 'Handmade homeware', styles: { 'font-family': '"Display", sans-serif' } }),
        ],
        truncated: false,
      };
      return {
        executionId: req.executionId,
        environment: req.environment,
        scenarioId: req.scenario.id,
        browserProvider: 'scripted',
        browserVersion: '131.0',
        startedAt: '2026-12-04T10:00:00.000Z',
        endedAt: '2026-12-04T10:00:01.000Z',
        steps: {
          steps: req.scenario.steps.map((s, index) => ({ index, action: s.action, outcome: 'succeeded' as const, url: req.baseUrl + '/', dialogOpen: false, durationMs: 1 })),
          completed: true,
          stoppedBefore: null,
        },
        checkpoints: [{ name: 'final', afterStep: req.scenario.steps.length - 1, screenshot: page(band), dom, axTree: { nodes: [] }, focusOrder: null, axe: null, missing: [] }],
        runtime: [],
        resources: {
          entries: [],
          ...(nav && fonts[req.environment].length ? { thirdParty: fonts[req.environment] } : {}),
          ...(nav && over.dropped && req.environment === 'preview' ? { thirdPartyDropped: over.dropped } : {}),
        },
        blocked: [],
        firstGuardedStep: null,
        authChallenge: null,
        browserSeconds: 1,
        capture: req.capture ?? 'full',
      };
    },
    async close() {},
  };
  return { provider, executions };
}

async function review(b: ReturnType<typeof browser>) {
  const config = configWith({
    scenarios: [
      {
        id: 'back-home',
        route: '/terms',
        steps: [
          { action: 'click', target: { role: 'link', name: 'Back home' } },
          { action: 'assert', expect: { kind: 'url', matches: '^/$' } },
        ],
      },
    ],
  });
  const engine = await createLocalEngine({
    repository: 'acme/shop',
    config,
    configVersion: 'test',
    browser: b.provider,
    models: {},
    clock: new ManualClock(),
    ids: new SequentialIds(),
    actor: 'local:test',
  });
  const pr: PullRequestInfo = {
    repository: 'acme/shop',
    number: 7,
    title: 'Footer copy',
    body: 'Rewords the footer.',
    labels: [],
    author: 'dev-ada',
    baseRef: 'main',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
    isFork: false,
    isDraft: false,
    files: [],
  };
  const outcome = await engine.review({
    pr,
    deployments: {
      production: { environment: 'production', url: 'https://app.example.com', provider: 'static', deploymentId: 'p', sha: 'a'.repeat(40), source: 'test', readyAt: null },
      preview: { environment: 'preview', url: 'https://preview.example.com', provider: 'static', deploymentId: 'v', sha: 'b'.repeat(40), source: 'test', readyAt: null },
    },
    only: { categories: ['visual'] },
  });
  expect(outcome.status, outcome.reason).toBe('succeeded');
  report = outcome.report!;
  // Only the navigation scenario's captures differ.
  return outcome.report!.findings.filter((f) => f.observation.scenarioId.includes('back-home'));
}
let report: ReviewReport;

describe('a navigation scenario on a page that is not rendered the same way twice', () => {
  it('[CLASS-010, CLASS-022] where production differs from itself, the difference on the page opened is environmental with cause self_variance, never inconclusive', async () => {
    const b = browser({ production: [30, 30, 30], second: [60, 60, 60], preview: [90, 90, 90] });
    const findings = await review(b);
    // Both production passes ran the navigation scenario.
    expect(b.executions.filter((e) => e.scenario.id.includes('back-home') && e.environment === 'production').map((e) => e.capture ?? 'full')).toEqual(['full', 'variance']);
    expect(findings.length).toBeGreaterThan(0);
    for (const f of findings) {
      expect(f.route).toBe('/');
      expect(f.classification).toBe('environmental_difference');
      expect(f.observation.environmentalCause).toBe('self_variance');
      expect(f.productionEvidence.length).toBeGreaterThan(0);
    }
  });

  it('[CLASS-009, CLASS-022] where production is stable but the environments were served different versions of a third-party style sheet, the difference names it and is environmental', async () => {
    const b = browser({ production: [30, 30, 30], second: [30, 30, 30], preview: [90, 90, 90] }, { production: [font('a')], preview: [font('b')] });
    const findings = await review(b);
    expect(findings.length).toBeGreaterThan(0);
    for (const f of findings) {
      expect(f.route).toBe('/');
      expect(f.classification).toBe('environmental_difference');
      expect(f.observation.environmentalCause).toBe('third_party_resource');
      // Named by host and path; the query (which can carry a key) is left out.
      expect(f.observation.summary).toContain('fonts.example-cdn.com/css2');
      expect(f.observation.summary).not.toContain('abc123');
    }
    // The report says which file was served in two versions, and what it was allowed to account for.
    expect(report.notes?.some((n) => n.includes('fonts.example-cdn.com/css2') && n.includes('display'))).toBe(true);
  });

  it("[CLASS-009, CLASS-022] a real pixel change where the differing font is not used is still reported as the pull request's", async () => {
    const b = browser({ production: [30, 30, 30], second: [30, 30, 30], preview: [90, 90, 90] }, { production: [font('a')], preview: [font('b')] }, { band: 'picture' });
    const pixels = (await review(b)).filter((f) => f.observation.kind === 'pixel_change');
    expect(pixels.length).toBeGreaterThan(0);
    for (const f of pixels) {
      expect(f.route).toBe('/');
      expect(f.observation.environmentalCause).toBeNull();
      expect(f.classification).not.toBe('environmental_difference');
    }
  });

  it('[CLASS-009] a third-party style sheet that is not a font accounts for nothing, and files not recorded are said in a note', async () => {
    const b = browser({ production: [30, 30, 30], second: [30, 30, 30], preview: [90, 90, 90] }, { production: [widget('a')], preview: [widget('b')] }, { dropped: { unreadable: 1, overLimit: 2 } });
    const pixels = (await review(b)).filter((f) => f.observation.kind === 'pixel_change');
    expect(pixels.length).toBeGreaterThan(0);
    for (const f of pixels) expect(f.observation.environmentalCause).toBeNull();
    expect(report.notes).toEqual(
      expect.arrayContaining([
        expect.stringContaining('widgets.example-chat.com/widget.css, a third-party style sheet that is not font faces only; no difference is put down to it'),
        expect.stringMatching(/^3 third-party style sheet\(s\) or font\(s\) in preview were not recorded by content \(1 could not be read, 2 were past the first 50 by URL\)/),
      ]),
    );
  });

  it('[CLASS-009, CLASS-010] where production is stable and the third-party files were the same, the preview difference is still reported as one', async () => {
    const b = browser({ production: [30, 30, 30], second: [30, 30, 30], preview: [90, 90, 90] }, { production: [font('a')], preview: [font('a')] });
    const findings = await review(b);
    const pixels = findings.filter((f) => f.observation.kind === 'pixel_change');
    expect(pixels.length).toBeGreaterThan(0);
    for (const f of pixels) {
      expect(f.route).toBe('/');
      expect(f.observation.environmentalCause).toBeNull();
      expect(f.classification).not.toBe('environmental_difference');
    }
  });
});
