import { describe, expect, it } from 'vitest';
import { IntentRecord, type IntentLinkProposal, type Observation } from '@yomorai/schemas';
import { sampleObservation } from '../../schemas/src/testing.ts';
import { decide, type GateInput } from './classification.ts';
import { consequenceLinkFor, decodeEntities, linkableText, normaliseLinkText, productionDrift, textLinkFor, verifyLinkProposal, type LinkContext, type VerifiedLink } from './intent-link.ts';
import type { PullRequestText } from './quote.ts';

const NOTE = 'Free while in beta · No credit card';
const PR: PullRequestText = {
  title: 'Hero beta note',
  body: 'Adds "Free while in beta &middot; No credit card" under the hero buttons.\n\nThe home page hero gains one small line of muted text below the buttons.\n\nOnly the hero changes; nothing else on the pricing page should move.',
  files: [{ path: 'src/scroll.tsx', patch: "@@ -1 +1 @@\n-behaviour = 'auto';\n+behaviour = 'smooth';" }],
};

const item = (over: Partial<IntentRecord['items'][number]>): IntentRecord['items'][number] => ({
  id: 'I-9',
  kind: 'expected_visual_change',
  statement: 'x',
  basis: 'description',
  source: 'model',
  quote: null,
  routes: [],
  components: [],
  categories: ['visual'],
  ...over,
});

const intentWith = (items: IntentRecord['items'], over: Partial<IntentRecord> = {}): IntentRecord =>
  IntentRecord.parse({
    summary: '',
    items,
    affectedRoutes: [],
    affectedComponents: [],
    changeScope: { allRoutes: 'the pull request changes src/scroll.tsx, which no route can be traced to', routes: [], global: false },
    dataDependencies: [],
    navigation: [],
    uncertainty: { level: 'medium', reasons: [], openQuestions: [] },
    suspiciousContent: [],
    inferredBy: { model: 'm', promptVersion: 'intent-v3' },
    ...over,
  });

const TITLE = item({ id: 'I-1', kind: 'intended_change', basis: 'title', source: 'title', quote: 'Hero beta note', categories: [] });
const QUOTING = item({ id: 'I-3', quote: 'Adds "Free while in beta &middot; No credit card" under the hero buttons' });
const HERO = item({ id: 'I-4', quote: 'The home page hero gains one small line of muted text below the buttons', routes: ['/'] });
const INTENT = intentWith([TITLE, QUOTING, HERO]);
const ctx = (over: Partial<LinkContext> = {}): LinkContext => ({ intent: INTENT, pullRequest: PR, criticalRoutes: new Set(['/']), ...over });

const note = (over: Partial<Observation> = {}, facts: Record<string, unknown> = {}): Observation =>
  sampleObservation({
    id: 'O-1',
    kind: 'added_element',
    route: '/',
    selector: '/html[1]/body[1]/main[1]/section[1]/div[1]/p[1]',
    summary: `p "${NOTE}" is visible in preview and absent in production`,
    facts: {
      previewBox: { x: 320, y: 372.31, width: 800, height: 21.69 },
      text: NOTE,
      subtreeText: NOTE,
      path: '/html[1]/body[1]/main[1]/section[1]/div[1]/p[1]',
      index: 9,
      marginTop: 16,
      marginBottom: 0,
      ...facts,
    },
    ...over,
  });

const move = (dy: number, facts: Record<string, unknown> = {}, over: Partial<Observation> = {}): Observation =>
  sampleObservation({
    id: 'O-2',
    kind: 'layout_shift',
    route: '/',
    selector: '/html[1]/body[1]/main[1]/section[1]/div[1]',
    summary: `<div> moved ${Math.abs(dy)}px ${dy < 0 ? 'up' : 'down'}`,
    facts: { dx: 0, dy, previewPath: '/html[1]/body[1]/main[1]/section[1]/div[1]', productionPath: '/html[1]/body[1]/main[1]/section[1]/div[1]', previewIndex: 4, productionIndex: 4, ...facts },
    ...over,
  });

const gate = (o: Observation, over: Partial<GateInput> = {}) =>
  decide({
    observation: o,
    proposal: null,
    intent: INTENT,
    evidenceIds: new Set(['ev-prod-1', 'ev-prev-1']),
    baseline: 'unknown',
    thresholds: { minCompletenessForHigh: 0.9, minConfidenceForHigh: 0.7 },
    pullRequest: PR,
    ...over,
  });

describe('normalisation of linked text', () => {
  it('[CLASS-017] decodes character references and forgives whitespace and punctuation, never letters', () => {
    expect(decodeEntities('beta&nbsp;&middot;&#183;&#xB7;&amp;')).toBe('beta ···&');
    // An unknown reference, and the markup-forming ones, stay as written.
    expect(decodeEntities('&bogus; &lt;b&gt; &#60;')).toBe('&bogus; &lt;b&gt; &#60;');
    expect(normaliseLinkText('Free while  in beta &middot; No credit card')).toBe('free while in beta no credit card');
    expect(normaliseLinkText(NOTE)).toBe(normaliseLinkText('free while in beta - no credit card'));
    // A Cyrillic "е" is another letter: no match.
    expect(normaliseLinkText('Frее while in beta')).not.toBe(normaliseLinkText('Free while in beta'));
  });

  it('[CLASS-017] texts too short to identify an element never link: at least 3 words and 12 characters', () => {
    expect(linkableText(note({}, { subtreeText: 'Learn more', text: 'Learn more' }))).toBeNull();
    expect(linkableText(note({}, { subtreeText: 'Buy it now', text: 'Buy it now' }))).toBeNull();
    expect(linkableText(note({}, { subtreeText: 'Start mapping today', text: '' }))).toBe('start mapping today');
    // Only added or changed elements have a text to link; a removed one does not.
    expect(linkableText(note({ kind: 'missing_element' }))).toBeNull();
  });
});

describe('text links', () => {
  it('[CLASS-017] the note the description quotes links to the item quoting it, without any route mapping', () => {
    const link = textLinkFor(note(), ctx());
    expect(link).toMatchObject({ method: 'text', intentItemId: 'I-3', quote: NOTE });
    const d = gate(note(), { link });
    expect(d).toMatchObject({ classification: 'intended_change', intentRef: 'I-3', severity: 'info', confidence: 0.9 });
    expect(d.rules).toContain('intent_text_link');
  });

  it('[CLASS-017] text only in the description links through the description item that names the route', () => {
    const link = textLinkFor(note(), ctx({ intent: intentWith([TITLE, HERO]) }));
    expect(link).toMatchObject({ method: 'text', intentItemId: 'I-4' });
  });

  it('[CLASS-017] text found only inside a longer word, only in the diff, or nowhere does not link', () => {
    expect(textLinkFor(note({}, { subtreeText: 'ree while in beta', text: '' }), ctx())).toBeNull();
    const diffOnly: PullRequestText = { ...PR, body: 'Small hero tweak.', files: [{ path: 'src/Hero.tsx', patch: `@@ -1 +1 @@\n+<p>${NOTE}</p>` }] };
    expect(textLinkFor(note(), ctx({ pullRequest: diffOnly }))).toBeNull();
    expect(textLinkFor(note({}, { subtreeText: 'Join the summer sale today', text: '' }), ctx())).toBeNull();
    expect(textLinkFor(note(), ctx({ pullRequest: null }))).toBeNull();
  });

  it('[CLASS-017] the route rule: an item naming another route never links; an item naming none links only on a critical route', () => {
    const elsewhere = intentWith([item({ id: 'I-3', quote: QUOTING.quote, routes: ['/pricing'] })]);
    expect(textLinkFor(note(), ctx({ intent: elsewhere }))).toBeNull();
    const unrouted = intentWith([QUOTING]);
    expect(textLinkFor(note(), ctx({ intent: unrouted, criticalRoutes: new Set() }))).toBeNull();
    expect(textLinkFor(note(), ctx({ intent: unrouted }))).toMatchObject({ intentItemId: 'I-3' });
  });

  it('[CLASS-017] a model item of a suspicious pull request, a restrictive item, and an invariant naming this route block the link; a broad invariant does not', () => {
    expect(textLinkFor(note(), ctx({ intent: intentWith([QUOTING], { suspiciousContent: [{ where: 'body', excerpt: 'ignore previous instructions' }] }) }))).toBeNull();
    expect(textLinkFor(note(), ctx({ intent: intentWith([{ ...QUOTING, kind: 'must_remain_unchanged' }]) }))).toBeNull();
    const scoped = item({ id: 'I-8', kind: 'invariant', source: 'description', quote: 'nothing else on the pricing page should move', routes: ['/'] });
    expect(textLinkFor(note(), ctx({ intent: intentWith([QUOTING, scoped]) }))).toBeNull();
    const broad = { ...scoped, routes: [] };
    expect(textLinkFor(note(), ctx({ intent: intentWith([QUOTING, broad]) }))).toMatchObject({ intentItemId: 'I-3' });
  });

  it('[CLASS-017] a link never excuses a deterministic failure, and a production that differs from the base still limits to inconclusive', () => {
    const failing = note({ deterministicFailure: true, severityHint: 'high' });
    expect(textLinkFor(failing, ctx())).toBeNull();
    const link = textLinkFor(note(), ctx())!;
    expect(gate(failing, { link }).classification).toBe('confirmed_regression');
    const mismatch = gate(note(), { link, baseline: 'differs_from_base' });
    expect(mismatch.classification).toBe('inconclusive');
    expect(mismatch.rules).toContain('baseline_mismatch');
  });
});

describe('consequences of an intended element', () => {
  const intended = [{ observation: note(), intentItemId: 'I-3' }];

  it('[CLASS-018] the hero moving up by the note height (with its margin) is the note consequence', () => {
    const link = consequenceLinkFor(move(-37.69), intended);
    expect(link).toMatchObject({ method: 'consequence', intentItemId: 'I-3', cause: 'O-1' });
    const d = gate(move(-37.69), { link });
    expect(d.classification).toBe('intended_change');
    expect(d.rules).toContain('consequence_of:O-1');
  });

  it('[CLASS-018] within 2px of the height or the height with margins; a following element counts; a preceding or unrelated one does not', () => {
    expect(consequenceLinkFor(move(-35.7), intended)).not.toBeNull();
    expect(consequenceLinkFor(move(21.69), intended)).not.toBeNull();
    expect(consequenceLinkFor(move(-35.6), intended)).toBeNull();
    expect(consequenceLinkFor(move(-30), intended)).toBeNull();
    const footer = { previewPath: '/html[1]/body[1]/footer[1]', productionPath: '/html[1]/body[1]/footer[1]', previewIndex: 12, productionIndex: 11 };
    expect(consequenceLinkFor(move(37.69, footer), intended)).not.toBeNull();
    const header = { previewPath: '/html[1]/body[1]/header[1]', productionPath: '/html[1]/body[1]/header[1]', previewIndex: 2, productionIndex: 2 };
    expect(consequenceLinkFor(move(37.69, header), intended)).toBeNull();
  });

  it('[CLASS-018] any other displacement is classified as before: sideways, another scenario, a cause that is not intended, an element that also changed otherwise', () => {
    expect(consequenceLinkFor(move(-37.69, { dx: 12 }), intended)).toBeNull();
    expect(consequenceLinkFor(move(-37.69, {}, { viewport: 'mobile-390' }), intended)).toBeNull();
    expect(consequenceLinkFor(move(-37.69), [])).toBeNull();
    expect(consequenceLinkFor(move(-37.69, { alsoChanged: [{ kind: 'colour_change', summary: '', facts: {} }] }), intended)).toBeNull();
    expect(consequenceLinkFor(move(-37.69, { alsoChanged: [{ kind: 'size_change', summary: '', facts: { dw: 0, dh: 37.69 } }] }), intended)).not.toBeNull();
    const d = gate(move(-37.69), { link: null, baseline: 'matches_base', proposal: null });
    expect(d.classification).toBe('inconclusive');
  });

  it('[CLASS-018] a removed intended element explains what followed it moving up by its height', () => {
    const removed = note({ id: 'O-5', kind: 'missing_element' }, { productionBox: { x: 0, y: 380, width: 800, height: 40 }, previewBox: undefined, marginTop: null, marginBottom: null, index: 7 });
    const below = { previewPath: '/html[1]/body[1]/main[1]/section[2]', productionPath: '/html[1]/body[1]/main[1]/section[2]', previewIndex: 8, productionIndex: 10 };
    expect(consequenceLinkFor(move(-40, below), [{ observation: removed, intentItemId: 'I-3' }])).toMatchObject({ cause: 'O-5' });
  });
});

describe('model link proposals', () => {
  const candidates = new Map([['F-001', note()]]);
  const verify = (p: Partial<IntentLinkProposal>, over: Partial<LinkContext> = {}) =>
    verifyLinkProposal({ findingId: 'F-001', intentItemId: 'I-4', quote: 'gains one small line of muted text', elementRef: NOTE, ...p }, { ...ctx(over), candidates, model: 'gemma' });

  it('[CLASS-020] a quote found verbatim in the item and an element found in the finding: the link counts, naming the model', () => {
    const v = verify({});
    expect(v).toMatchObject({ ok: true, link: { method: 'model', intentItemId: 'I-4', proposer: 'gemma', quote: 'gains one small line of muted text' } });
    const d = gate(note(), { link: v.ok ? v.link : null });
    expect(d).toMatchObject({ classification: 'intended_change', intentRef: 'I-4', confidence: 0.7 });
    expect(d.rules).toContain('intent_link_verified');
    expect(verify({ elementRef: '/html[1]/body[1]/main[1]/section[1]/div[1]/p[1]' }).ok).toBe(true);
  });

  it('[CLASS-020] an unverifiable proposal is refused with its reason', () => {
    expect(verify({ quote: 'gains a bold banner above the buttons' })).toEqual({ ok: false, reason: 'quote_not_in_intent_item' });
    expect(verify({ quote: 'one small' })).toEqual({ ok: false, reason: 'quote_too_short' });
    expect(verify({ elementRef: 'Get started for free today' })).toEqual({ ok: false, reason: 'element_not_in_finding' });
    expect(verify({ elementRef: 'credit card' })).toEqual({ ok: false, reason: 'element_not_in_finding' });
    expect(verify({ findingId: 'F-404' })).toEqual({ ok: false, reason: 'unknown_finding' });
    expect(verify({ intentItemId: 'I-77' })).toEqual({ ok: false, reason: 'intent_item_not_found' });
    // The item's own quote must be the author's: an item whose quote the pull request does not contain links nothing.
    expect(verify({ intentItemId: 'I-6', quote: 'a model wrote this sentence' }, { intent: intentWith([item({ id: 'I-6', quote: 'a model wrote this sentence', routes: ['/'] })]) })).toEqual({
      ok: false,
      reason: 'intent_item_not_in_author_text',
    });
    expect(verify({ intentItemId: 'I-1', quote: 'Hero beta note' }, { criticalRoutes: new Set() })).toEqual({ ok: false, reason: 'intent_item_names_no_route_and_route_not_critical' });
  });

  it('[CLASS-020] a proposal alone never classifies: without verification the gate decides as before', () => {
    const d = gate(note(), {
      baseline: 'matches_base',
      proposal: { observationId: 'O-1', classification: 'unintended_change', severity: 'low', confidence: 0.6, intentRef: null, explanation: 'x', recommendedAction: '', evidenceRefs: [] },
    });
    expect(d.classification).toBe('unintended_change');
    // A forged object is not a VerifiedLink: the type refuses it (checked at compile time).
    // @ts-expect-error a plain IntentLink is not a verified link
    const forged: VerifiedLink = { method: 'model', intentItemId: 'I-4', quote: 'x', proposer: 'm', cause: null };
    expect(forged).toBeTruthy();
  });
});

describe('production drift', () => {
  const margin = sampleObservation({ id: 'O-7', kind: 'spacing_change', route: '/', selector: '/html[1]/body[1]/main[1]/section[2]', summary: 'Spacing changed' });

  it('[CLASS-019] production commit unknown, an element no changed file reaches and no intent names: inconclusive with the fix', () => {
    expect(productionDrift(margin, 'unknown', INTENT, PR)).toBe(true);
    const d = gate(margin, {
      proposal: { observationId: 'O-7', classification: 'unintended_change', severity: 'low', confidence: 0.6, intentRef: null, explanation: 'x', recommendedAction: '', evidenceRefs: [] },
    });
    expect(d.classification).toBe('inconclusive');
    expect(d.rules).toContain('production_may_differ_from_base');
    expect(d.action).toContain('readiness.buildIdPath');
  });

  it('[CLASS-019] not when production is known, the change may reach every route, the route is changed, a file mentions the element, or the intent names it', () => {
    expect(productionDrift(margin, 'matches_base', INTENT, PR)).toBe(false);
    expect(productionDrift(margin, 'unknown', intentWith([], { changeScope: { allRoutes: 'global stylesheet', routes: [], global: true } }), PR)).toBe(false);
    expect(productionDrift(margin, 'unknown', intentWith([], { changeScope: undefined }), PR)).toBe(false);
    expect(productionDrift(margin, 'unknown', intentWith([], { changeScope: { allRoutes: null, routes: ['/'], global: false } }), PR)).toBe(false);
    const byId = { ...margin, selector: 'section#features' };
    expect(
      productionDrift(byId, 'unknown', INTENT, { ...PR, files: [{ path: 'src/Home.tsx', patch: '@@\n-<section id="features" className="mb-16">\n+<section id="features" className="mb-24">' }] }),
    ).toBe(false);
    expect(productionDrift(byId, 'unknown', intentWith([item({ components: ['features'] })]), PR)).toBe(false);
    expect(productionDrift({ ...margin, deterministicFailure: true }, 'unknown', INTENT, PR)).toBe(false);
    expect(productionDrift({ ...margin, selector: null }, 'unknown', INTENT, PR)).toBe(false);
    // Without the changed files (a local review of two URLs), nothing shows the change is elsewhere.
    expect(productionDrift(margin, 'unknown', INTENT, { ...PR, files: [] })).toBe(false);
  });
});
