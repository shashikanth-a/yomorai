/**
 * Evidence pipeline for the landing site (LAND-003).
 *
 * Runs real local reviews of the sample application with the repository's
 * engine, then exports what the page shows: screenshots, DOM boxes,
 * accessibility nodes, the request waterfall, the diff mask, findings, intent,
 * scenarios and cost. Nothing on the page is typed in by hand; if this export
 * is missing the site does not build.
 *
 *   pnpm --filter @yomorai/landing evidence
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import type { AxTree, DomNode, DomSnapshot, EvidenceItem, Finding, ResourceTiming, ReviewReport } from '../../../packages/schemas/src/index.ts';
import { matchNodes } from '../../../packages/analysis-dom/src/index.ts';
import { readVerified } from '../../../packages/storage/src/index.ts';
import { fixtureModel } from '../../../verification/e2e/fixture-model.ts';
import { reviewVariant, type VariantReview } from '../../../verification/e2e/review.ts';
import { builtVariant } from '../../../verification/e2e/sample.ts';
import { renderCheck, renderComment, renderText } from '../../../packages/reporting/src/index.ts';

const here = fileURLToPath(new URL('..', import.meta.url));
const dataDir = join(here, 'src', 'data');
const pubDir = join(here, 'public', 'evidence');
const MAIN = { variant: 'visual-regression', route: '/checkout', scenario: 'sc-visit-checkout-desktop-1440', mobileScenario: 'sc-visit-checkout-mobile-390' };
const EXTRA = ['a11y-regression', 'functional-regression', 'runtime-error'] as const;
const PIXEL_THRESHOLD = 0.1; // AnalysisConfig.visual.pixelThreshold default

const round = (n: number, p = 2) => Math.round(n * 10 ** p) / 10 ** p;
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const json = (b: Uint8Array) => JSON.parse(Buffer.from(b).toString('utf8')) as unknown;

interface Exported {
  file: string;
  role: string;
  evidenceId: string;
  kind: string;
  sha256: string;
  bytes: number;
  environment: string;
  viewport: string;
  scenarioId: string;
  checkpoint: string;
  capturedAt: string;
  browser: string;
}

async function collect(r: VariantReview) {
  const { store, deps } = r.engine;
  const id = r.outcome.reviewId;
  const evidence = await store.listEvidence(id);
  const report = (await store.getReport(id)) as ReviewReport | null;
  if (!report) throw new Error('review ' + id + ' produced no report (' + r.outcome.status + ')');
  const findings = await store.listFindings(id);
  const intent = await store.getIntent(id);
  const scenarios = await store.listScenarios(id);
  const pick = (kind: string, environment: string, scenarioId: string, checkpoint = 'final') => {
    const item = evidence.find(
      (e) => e.kind === kind && e.metadata.environment === environment && e.metadata.scenarioId === scenarioId && e.metadata.checkpoint === checkpoint && e.metadata.pass === 1,
    );
    if (!item) throw new Error(`missing evidence ${kind}/${environment}/${scenarioId}/${checkpoint}`);
    return item;
  };
  const read = async (item: EvidenceItem) => readVerified(deps.blobs, item.sha256);
  return { id, evidence, report, findings, intent, scenarios, pick, read };
}

const exported: Exported[] = [];
function record(file: string, role: string, item: EvidenceItem) {
  exported.push({
    file,
    role,
    evidenceId: item.id,
    kind: item.kind,
    sha256: item.sha256,
    bytes: item.bytes,
    environment: item.metadata.environment,
    viewport: item.metadata.viewport,
    scenarioId: item.metadata.scenarioId,
    checkpoint: item.metadata.checkpoint,
    capturedAt: item.metadata.timestamp,
    browser: item.metadata.browserProvider + ' ' + item.metadata.browserVersion,
  });
}

function crop(src: PNG, box: { x: number; y: number; width: number; height: number }, pad = 28): PNG {
  const x0 = Math.max(0, Math.floor(box.x - pad));
  const y0 = Math.max(0, Math.floor(box.y - pad));
  const x1 = Math.min(src.width, Math.ceil(box.x + box.width + pad));
  const y1 = Math.min(src.height, Math.ceil(box.y + box.height + pad));
  const out = new PNG({ width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) });
  PNG.bitblt(src, out, x0, y0, out.width, out.height, 0, 0);
  return out;
}

/** Per-pixel colour distance in pixelmatch's YIQ metric, normalised so that a pixel differs at threshold t iff value/255 > t. */
function deltaMap(a: PNG, b: PNG): { png: PNG; ratioAtDefault: number } {
  const w = Math.min(a.width, b.width);
  const h = Math.min(a.height, b.height);
  const out = new PNG({ width: w, height: h, colorType: 0, inputColorType: 0, bitDepth: 8 } as ConstructorParameters<typeof PNG>[0]);
  const gray = Buffer.alloc(w * h);
  let over = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * a.width + x) * 4;
      const j = (y * b.width + x) * 4;
      const dr = a.data[i]! - b.data[j]!;
      const dg = a.data[i + 1]! - b.data[j + 1]!;
      const db = a.data[i + 2]! - b.data[j + 2]!;
      const yy = dr * 0.29889531 + dg * 0.58662247 + db * 0.11448223;
      const ii = dr * 0.59597799 - dg * 0.2741761 - db * 0.32180189;
      const qq = dr * 0.21147017 - dg * 0.52261711 + db * 0.31114694;
      const d = Math.sqrt((0.5053 * yy * yy + 0.299 * ii * ii + 0.1957 * qq * qq) / 35215);
      const v = Math.min(255, Math.round(d * 255));
      gray[y * w + x] = v;
      if (v / 255 > PIXEL_THRESHOLD) over++;
    }
  }
  out.data = gray;
  return { png: out, ratioAtDefault: over / (w * h) };
}

function maskRatio(mask: PNG): number {
  let on = 0;
  for (let i = 0; i < mask.data.length; i += 4) if (mask.data[i + 3]! > 0 && mask.data[i]! > 200 && mask.data[i + 1]! < 80) on++;
  return on / (mask.width * mask.height);
}

const LANDMARKS = new Set(['header', 'nav', 'main', 'footer', 'section', 'form', 'aside', 'h1', 'h2', 'h3']);

function domPlate(s: DomSnapshot) {
  return s.nodes
    .filter((n) => n.box && n.visible && n.box.width > 0 && n.box.height > 0 && n.tag !== 'body' && n.tag !== 'html')
    .map((n) => ({
      id: n.id,
      d: n.depth,
      t: n.tag,
      r: n.role,
      n: n.name ? n.name.slice(0, 60) : null,
      b: [round(n.box!.x, 1), round(n.box!.y, 1), round(n.box!.width, 1), round(n.box!.height, 1)],
      l: LANDMARKS.has(n.tag) ? 1 : 0,
      i: n.interactive ? 1 : 0,
    }));
}

const AX_SKIP = new Set(['StaticText', 'InlineTextBox', 'RootWebArea', 'generic', 'none', 'LineBreak', 'ListMarker']);
const TAG_ROLE: Record<string, string> = {
  banner: 'header',
  contentinfo: 'footer',
  main: 'main',
  navigation: 'nav',
  list: 'ul',
  listitem: 'li',
  LabelText: 'label',
  paragraph: 'p',
  time: 'time',
  form: 'form',
};

/** Places accessibility nodes on the page by pairing them with DOM elements of the same role and name, in document order. */
function axPlate(tree: AxTree, dom: DomSnapshot) {
  const used = new Set<number>();
  const parentOf = new Map(tree.nodes.map((n) => [n.id, n.parent]));
  const depthOf = (id: string) => {
    let d = 0;
    let p = parentOf.get(id) ?? null;
    while (p) {
      d++;
      p = parentOf.get(p) ?? null;
    }
    return d;
  };
  const find = (role: string, name: string): DomNode | undefined => {
    const ok = (n: DomNode) => !used.has(n.id) && n.box && n.visible;
    return (
      dom.nodes.find((n) => ok(n) && n.role === role && (n.name ?? '').trim() === name.trim()) ??
      dom.nodes.find((n) => ok(n) && n.role === role && name === '') ??
      dom.nodes.find((n) => ok(n) && TAG_ROLE[role] === n.tag && (name === '' || (n.name ?? n.text).trim() === name.trim())) ??
      dom.nodes.find((n) => ok(n) && TAG_ROLE[role] === n.tag)
    );
  };
  const out: { id: string; role: string; name: string; d: number; b: number[] | null; f: number }[] = [];
  for (const n of tree.nodes) {
    if (AX_SKIP.has(n.role)) continue;
    const m = find(n.role, n.name);
    if (m) used.add(m.id);
    out.push({
      id: n.id,
      role: n.role,
      name: n.name.slice(0, 60),
      d: depthOf(n.id),
      b: m?.box ? [round(m.box.x, 1), round(m.box.y, 1), round(m.box.width, 1), round(m.box.height, 1)] : null,
      f: n.focusable ? 1 : 0,
    });
  }
  return { total: tree.nodes.length, nodes: out };
}

function waterfall(t: ResourceTiming) {
  return t.entries.map((e) => ({
    path: new URL(e.url).pathname.replace(/index-[\w-]+\./, 'index-[hash].'),
    type: e.type,
    start: round(e.startTime, 1),
    duration: round(e.duration, 1),
    bytes: e.transferSize,
    status: e.status ?? null,
  }));
}

const compactFinding = (f: Finding) => ({
  id: f.id,
  category: f.category,
  kind: f.observation.kind,
  classification: f.classification,
  severity: f.severity,
  confidence: f.confidence,
  route: f.route,
  viewport: f.viewport,
  scenarioId: f.observation.scenarioId,
  checkpoint: f.observation.checkpoint,
  intentRef: f.intentRef,
  summary: f.observation.summary,
  explanation: f.explanation,
  recommendedAction: f.recommendedAction,
  region: f.observation.region
    ? { x: round(f.observation.region.x, 1), y: round(f.observation.region.y, 1), width: round(f.observation.region.width, 1), height: round(f.observation.region.height, 1) }
    : null,
  selector: f.observation.selector ?? null,
  environmentalCause: f.environmentalCause,
  rules: f.gate.rules,
  proposed: f.gate.proposed,
  evidence: { production: f.productionEvidence.length, preview: f.previewEvidence.length },
});

async function main() {
  rmSync(pubDir, { recursive: true, force: true });
  mkdirSync(pubDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // ---- The designated review: PR "Tidy footer spacing" against the sample storefront.
  let performance: unknown = undefined;
  let performanceNote = 'not configured for this run';
  if (process.env.EVIDENCE_PERF === '1') {
    const { lighthousePerformanceProvider } = await import('../../../apps/perf-runner/src/lighthouse.ts');
    performance = lighthousePerformanceProvider();
    performanceNote = 'lighthouse-local-chromium';
  }
  // Commit ids: the content hash of each build (git-style SHA-1 over the sorted `path:sha256` of every
  // file in the built variant), so they are stable across rebuilds and change only when the code does.
  const shaOf = async (variant: string) => {
    const dir = await builtVariant(variant);
    const lines: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else lines.push(relative(dir, p).split('\\').join('/') + ':' + sha256(readFileSync(p)));
      }
    };
    walk(dir);
    return createHash('sha1').update(lines.sort().join('\n')).digest('hex');
  };
  const baseSha = await shaOf('baseline');
  const shasFor = async (variant: string) => ({ base: baseSha, head: await shaOf(variant) });
  console.warn('reviewing', MAIN.variant, '…');
  const t0 = Date.now();
  const r = await reviewVariant(MAIN.variant, {
    shas: await shasFor(MAIN.variant),
    models: { reasoning: fixtureModel(MAIN.variant) },
    only: { routes: [MAIN.route] },
    // The showcase compares every scenario it derives for the page (the default caps derived scenarios at 2 per
    // route and viewport to keep reviews fast).
    config: { defaultViewports: ['desktop-1440', 'mobile-390'], budgets: { limits: { maxDerivedPerRoute: 4 } } },
    ...(performance ? { performance: performance as never } : {}),
  });
  const wallMs = Date.now() - t0;
  try {
    if (r.outcome.status !== 'succeeded') throw new Error('review did not succeed: ' + r.outcome.status + ' ' + (r.outcome.reason ?? ''));
    const c = await collect(r);
    const items = {
      prodShot: c.pick('screenshot', 'production', MAIN.scenario),
      prevShot: c.pick('screenshot', 'preview', MAIN.scenario),
      prodDom: c.pick('dom_snapshot', 'production', MAIN.scenario),
      prevDom: c.pick('dom_snapshot', 'preview', MAIN.scenario),
      prodAx: c.pick('ax_tree', 'production', MAIN.scenario),
      prevAx: c.pick('ax_tree', 'preview', MAIN.scenario),
      prodRes: c.pick('resource_timing', 'production', MAIN.scenario),
      prevRes: c.pick('resource_timing', 'preview', MAIN.scenario),
      mask: c.pick('diff_mask', 'preview', MAIN.scenario),
    };
    const bytes = Object.fromEntries(await Promise.all(Object.entries(items).map(async ([k, v]) => [k, await c.read(v)] as const))) as Record<keyof typeof items, Uint8Array>;

    const write = (file: string, role: string, item: EvidenceItem, data: Uint8Array) => {
      writeFileSync(join(pubDir, file), data);
      record('evidence/' + file, role, item);
    };
    write('production.png', 'pixels plate, production', items.prodShot, bytes.prodShot);
    write('preview.png', 'pixels plate, preview', items.prevShot, bytes.prevShot);
    write('diff-mask.png', 'diff mask written by the visual analysis', items.mask, bytes.mask);
    write('production-dom.json', 'DOM plate, production', items.prodDom, bytes.prodDom);
    write('preview-dom.json', 'DOM plate, preview', items.prevDom, bytes.prevDom);
    write('production-ax.json', 'accessibility plate, production', items.prodAx, bytes.prodAx);
    write('preview-ax.json', 'accessibility plate, preview', items.prevAx, bytes.prevAx);
    write('production-resources.json', 'performance plate, production', items.prodRes, bytes.prodRes);
    write('preview-resources.json', 'performance plate, preview', items.prevRes, bytes.prevRes);

    const prodPng = PNG.sync.read(Buffer.from(bytes.prodShot));
    const prevPng = PNG.sync.read(Buffer.from(bytes.prevShot));
    const maskPng = PNG.sync.read(Buffer.from(bytes.mask));
    const delta = deltaMap(prodPng, prevPng);
    const deltaBytes = PNG.sync.write(delta.png, { colorType: 0, inputColorType: 0 });
    writeFileSync(join(pubDir, 'delta.png'), deltaBytes);

    const prodDom = json(bytes.prodDom) as DomSnapshot;
    const prevDom = json(bytes.prevDom) as DomSnapshot;
    const match = matchNodes(prodDom, prevDom);
    const pById = new Map(prodDom.nodes.map((n) => [n.id, n]));
    const qById = new Map(prevDom.nodes.map((n) => [n.id, n]));
    const moved = match.pairs
      .map(([p, q]) => ({ p: pById.get(p)!, q: qById.get(q)! }))
      .filter(
        ({ p, q }) =>
          p.box && q.box && (Math.abs(p.box.x - q.box.x) > 0.5 || Math.abs(p.box.y - q.box.y) > 0.5 || Math.abs(p.box.width - q.box.width) > 0.5 || Math.abs(p.box.height - q.box.height) > 0.5),
      )
      .map(({ p, q }) => ({
        p: p.id,
        q: q.id,
        path: q.path,
        dx: round(q.box!.x - p.box!.x, 1),
        dy: round(q.box!.y - p.box!.y, 1),
        dw: round(q.box!.width - p.box!.width, 1),
        dh: round(q.box!.height - p.box!.height, 1),
      }));

    const prodAx = axPlate(json(bytes.prodAx) as AxTree, prodDom);
    const prevAx = axPlate(json(bytes.prevAx) as AxTree, prevDom);
    const axKey = (n: { role: string; name: string }) => n.role + '\u0000' + n.name;
    const prodAxKeys = new Map<string, number>();
    for (const n of prodAx.nodes) prodAxKeys.set(axKey(n), (prodAxKeys.get(axKey(n)) ?? 0) + 1);
    const axChanged: string[] = [];
    for (const n of prevAx.nodes) {
      const k = axKey(n);
      const left = prodAxKeys.get(k) ?? 0;
      if (left > 0) prodAxKeys.set(k, left - 1);
      else axChanged.push(n.id);
    }
    const axRemoved = [...prodAxKeys.values()].reduce((a, b) => a + b, 0);

    const prodWf = waterfall(json(bytes.prodRes) as ResourceTiming);
    const prevWf = waterfall(json(bytes.prevRes) as ResourceTiming);

    const sceneFindings = c.findings.filter((f) => f.observation.scenarioId === MAIN.scenario && f.observation.checkpoint === 'final');
    // Each moved element is attributed to the finding whose element is it or its nearest ancestor.
    const movedOut = moved.map(({ path, ...m }) => {
      const owner = sceneFindings
        .filter((f) => f.observation.selector && (path === f.observation.selector || path.startsWith(f.observation.selector + '/')))
        .sort((a, b) => b.observation.selector!.length - a.observation.selector!.length || a.id.localeCompare(b.id))[0];
      return { ...m, f: owner?.id ?? null, c: owner?.classification ?? null };
    });
    const differences = sceneFindings.map((f) => {
      const facts = f.observation.facts as Record<string, unknown>;
      const box = (v: unknown) => (v && typeof v === 'object' && 'x' in (v as object) ? (v as { x: number; y: number; width: number; height: number }) : null);
      return {
        ...compactFinding(f),
        plate: f.category === 'visual' ? 'dom' : f.category === 'dom' ? 'dom' : f.category === 'accessibility' ? 'a11y' : f.category === 'performance' ? 'perf' : 'pixels',
        productionBox: box(facts.productionBox),
        previewBox: box(facts.previewBox),
        pixelRegions: Array.isArray(facts.pixelRegions) ? (facts.pixelRegions as { x: number; y: number; width: number; height: number }[]) : [],
      };
    });
    // Evidence crops for the findings shown in the ledger.
    for (const d of differences) {
      if (!d.region) continue;
      const union = d.productionBox
        ? {
            x: Math.min(d.region.x, d.productionBox.x),
            y: Math.min(d.region.y, d.productionBox.y),
            width: Math.max(d.region.x + d.region.width, d.productionBox.x + d.productionBox.width) - Math.min(d.region.x, d.productionBox.x),
            height: Math.max(d.region.y + d.region.height, d.productionBox.y + d.productionBox.height) - Math.min(d.region.y, d.productionBox.y),
          }
        : d.region;
      if (union.width > 900) continue;
      writeFileSync(join(pubDir, `crop-${d.id}-production.png`), PNG.sync.write(crop(prodPng, union)));
      writeFileSync(join(pubDir, `crop-${d.id}-preview.png`), PNG.sync.write(crop(prevPng, union)));
      (d as { crop?: unknown }).crop = {
        production: `evidence/crop-${d.id}-production.png`,
        preview: `evidence/crop-${d.id}-preview.png`,
        width: crop(prevPng, union).width,
        height: crop(prevPng, union).height,
      };
    }

    const maskedSel = c.report.maskedRegions.find((m) => m.viewport === 'desktop-1440');
    const maskedNode = prevDom.nodes.find((n) => n.attrs['data-testid'] === 'now');
    const count = (cls: string, list = c.findings) => list.filter((f) => f.classification === cls).length;
    const tally = (list: Finding[]) => ({
      total: list.length,
      intended: count('intended_change', list),
      unintended: count('unintended_change', list),
      regression: count('confirmed_regression', list),
      inconclusive: count('inconclusive', list),
      environmental: count('environmental_difference', list),
    });

    const specimen = {
      route: MAIN.route,
      viewport: { name: 'desktop-1440', width: prodDom.viewport.width, height: prodDom.viewport.height },
      scenarioId: MAIN.scenario,
      textures: { production: 'evidence/production.png', preview: 'evidence/preview.png', mask: 'evidence/diff-mask.png', delta: 'evidence/delta.png', width: prodPng.width, height: prodPng.height },
      production: { sha: c.report.target.baseSha, dom: domPlate(prodDom), domTotal: prodDom.nodes.length, maxDepth: Math.max(...prodDom.nodes.map((n) => n.depth)), ax: prodAx, waterfall: prodWf },
      preview: { sha: c.report.target.headSha, dom: domPlate(prevDom), domTotal: prevDom.nodes.length, maxDepth: Math.max(...prevDom.nodes.map((n) => n.depth)), ax: prevAx, waterfall: prevWf },
      match: { pairs: match.pairs, onlyProduction: match.onlyProduction, onlyPreview: match.onlyPreview, moved: movedOut },
      ax: { changed: axChanged, removed: axRemoved },
      visual: { maskRatio: maskRatio(maskPng), pixelThreshold: PIXEL_THRESHOLD, deltaRatioAtThreshold: delta.ratioAtDefault },
      masked: maskedSel && maskedNode?.box ? [{ selector: maskedSel.selector, reason: maskedSel.reason, box: maskedNode.box }] : [],
      differences,
      tally: tally(sceneFindings),
    };
    writeFileSync(join(dataDir, 'specimen.json'), JSON.stringify(specimen));

    const review = {
      reviewId: c.id,
      variant: MAIN.variant,
      status: r.outcome.status,
      conclusion: c.report.conclusion,
      generatedAt: c.report.generatedAt,
      wallMs,
      pr: {
        repository: r.pr.repository,
        number: r.pr.number,
        title: r.pr.title,
        body: r.pr.body,
        author: r.pr.author,
        labels: r.pr.labels,
        baseSha: r.pr.baseSha,
        headSha: r.pr.headSha,
        files: r.pr.files.map((f) => ({ path: f.path, status: f.status, additions: f.additions, deletions: f.deletions })),
      },
      baseline: c.report.baseline,
      partial: c.report.partial,
      categories: c.report.categories,
      costUsd: c.report.costUsd,
      intent: c.intent,
      scenarios: c.scenarios.map((s) => ({ id: s.id, name: s.name, route: s.route, viewport: s.viewport, impact: s.impact, status: s.status, steps: s.steps.length, sources: s.sources })),
      maskedRegions: c.report.maskedRegions,
      evidenceGaps: c.report.evidenceGaps,
      performance: c.report.performance,
      performanceProvider: performanceNote,
      findings: c.findings.map(compactFinding),
      tally: tally(c.findings),
      sceneTally: tally(sceneFindings),
      viewports: [...new Set(c.scenarios.map((s) => s.viewport))],
      evidenceCount: c.evidence.length,
      browser: items.prevShot.metadata.browserProvider + ' ' + items.prevShot.metadata.browserVersion,
      diff: {
        visualRatio: specimen.visual.maskRatio,
        domMoved: moved.length,
        domOnlyProduction: match.onlyProduction.length,
        domOnlyPreview: match.onlyPreview.length,
        axNew: c.findings.filter((f) => f.category === 'accessibility').length,
      },
      model: { reasoning: 'fixture-reasoning-model', note: (JSON.parse(readFileSync(join(here, '..', '..', 'fixtures', 'variants', MAIN.variant, 'model.json'), 'utf8')) as { note: string }).note },
    };
    writeFileSync(join(dataDir, 'review.json'), JSON.stringify(review, null, 1));

    // ---- The three published surfaces, rendered by @yomorai/reporting from the stored report.
    // GH-008: the comment embeds a production and a preview crop for each visual finding. A deployment serves them
    // under capability URLs; here they are the crops exported above, cut from the same stored screenshots. The
    // renderer accepts only absolute URLs, so they are rendered under a reserved host and made site-relative.
    const CROP_BASE = 'https://evidence.invalid/';
    const images = Object.fromEntries(
      differences.flatMap((d) => {
        const cut = (d as { crop?: { production: string; preview: string } }).crop;
        return cut ? [[d.id, { production: CROP_BASE + cut.production, preview: CROP_BASE + cut.preview }]] : [];
      }),
    );
    writeFileSync(join(dataDir, 'comment.md'), renderComment(c.report, { images }).replaceAll(CROP_BASE, '/'));
    writeFileSync(join(dataDir, 'check.json'), JSON.stringify(renderCheck(c.report, { state: 'succeeded' }), null, 1));
    writeFileSync(join(dataDir, 'cli.txt'), renderText(c.report, { color: false }));

    // ---- Further reviews, one example each for the ledger.
    const examples: unknown[] = [];
    const extraProvenance: unknown[] = [];
    for (const variant of EXTRA) {
      const expected = JSON.parse(readFileSync(join(here, '..', '..', 'fixtures', 'variants', variant, 'expected.json'), 'utf8')) as { routes: string[] | null };
      console.warn('reviewing', variant, '…');
      const x = await reviewVariant(variant, { shas: await shasFor(variant), models: { reasoning: fixtureModel(variant) }, ...(expected.routes ? { only: { routes: expected.routes } } : {}) });
      try {
        if (x.outcome.status !== 'succeeded') throw new Error(variant + ' did not succeed');
        const xc = await collect(x);
        const order = ['confirmed_regression', 'unintended_change', 'inconclusive', 'intended_change', 'environmental_difference'];
        const byCat = new Map<string, Finding>();
        for (const f of [...xc.findings].sort((a, b) => order.indexOf(a.classification) - order.indexOf(b.classification))) if (!byCat.has(f.category)) byCat.set(f.category, f);
        for (const f of byCat.values()) {
          const out: Record<string, unknown> = { variant, pr: { number: x.pr.number, title: x.pr.title }, reviewId: xc.id, ...compactFinding(f) };
          const shot = xc.evidence.find((e) => e.kind === 'screenshot' && e.metadata.environment === 'preview' && f.previewEvidence.includes(e.id)) ?? null;
          if (shot && f.observation.region && f.observation.region.width < 900 && f.observation.region.width > 0) {
            const png = PNG.sync.read(Buffer.from(await xc.read(shot)));
            const cut = crop(png, f.observation.region);
            const file = `example-${variant}-${f.id}.png`;
            writeFileSync(join(pubDir, file), PNG.sync.write(cut));
            out.crop = { preview: 'evidence/' + file, width: cut.width, height: cut.height };
            record('evidence/' + file, 'ledger example crop (' + variant + ' ' + f.id + ')', shot);
          }
          examples.push(out);
        }
        extraProvenance.push({
          variant,
          reviewId: xc.id,
          pr: { number: x.pr.number, title: x.pr.title },
          baseSha: x.pr.baseSha,
          headSha: x.pr.headSha,
          conclusion: xc.report.conclusion,
          findings: xc.findings.length,
          generatedAt: xc.report.generatedAt,
        });
      } finally {
        await x.close();
      }
    }
    writeFileSync(join(dataDir, 'examples.json'), JSON.stringify(examples, null, 1));

    const provenance = {
      description: 'Everything the landing page shows about a review was exported from these local reviews of the sample application (apps/sample-app) by the engine in this repository.',
      generatedAt: new Date().toISOString(),
      generator: 'apps/landing/scripts/build-evidence.ts',
      review: {
        id: c.id,
        variant: MAIN.variant,
        repository: r.pr.repository,
        pr: { number: r.pr.number, title: r.pr.title, author: r.pr.author },
        baseSha: r.pr.baseSha,
        headSha: r.pr.headSha,
        conclusion: c.report.conclusion,
        findings: c.findings.length,
        evidenceItems: c.evidence.length,
        reportGeneratedAt: c.report.generatedAt,
        costUsd: c.report.costUsd,
      },
      notes: [
        'Production is the sample application baseline and the preview is the "' + MAIN.variant + '" variant, both served on the loopback interface and captured with local Chromium.',
        'The commit SHAs are the content hash of each build: the SHA-1 of the sorted list of path:sha256 for every file in the built variant (apps/landing/scripts/build-evidence.ts). The sample application has no public repository; each build serves its id at /build-id.',
        "Model proposals came from the repository's authored evaluation fixture (fixtures/variants/" +
          MAIN.variant +
          '/model.json), not from a live model. Classifications were decided by the deterministic gate.',
        'delta.png is derived at export time from the two stored screenshots (per-pixel colour distance, the metric the visual analysis uses) so the tolerance control can be shown; crops are cut from the stored screenshots.',
        'Performance (Lighthouse) measurement: ' + performanceNote + '.',
      ],
      evidence: exported,
      derived: [{ file: 'evidence/delta.png', sha256: sha256(deltaBytes), from: [items.prodShot.id, items.prevShot.id] }],
      otherReviews: extraProvenance,
    };
    writeFileSync(join(dataDir, 'provenance.json'), JSON.stringify(provenance, null, 1));
    writeFileSync(join(pubDir, 'provenance.json'), JSON.stringify(provenance, null, 1));
    console.warn('exported review', c.id, '·', c.findings.length, 'findings ·', exported.length, 'evidence files');
  } finally {
    await r.close();
  }
}

await main();
process.exit(0);
