import { describe, expect, it } from 'vitest';
import type { Finding, ReviewReport } from '@yomorai/schemas';
import { BODY_QUOTING_NOTE, BODY_WITHOUT_NOTE, downLinker, NOTE, scriptedLinker, SHIFT, trialReview } from './hero-note-trial.ts';

/**
 * The hosted trial's review, end to end through the engine (CLASS-017, CLASS-018, CLASS-019, CLASS-020):
 * the classifier still says "unintended" for everything, as in the trial; the gate decides.
 */

const byKind = (report: ReviewReport, kind: string): Finding[] => report.findings.filter((f) => f.observation.kind === kind);
const noteFindings = (r: ReviewReport) => byKind(r, 'added_element').filter((f) => f.observation.summary.includes('Free while in beta'));
const heroMoves = (r: ReviewReport) => byKind(r, 'layout_shift');
const marginDrift = (r: ReviewReport) => byKind(r, 'spacing_change');

describe('the hero note trial', () => {
  it('[CLASS-017, CLASS-018, CLASS-019] the note is intended by its verbatim text, the hero move is its consequence, the untouched margin is production drift', async () => {
    const { outcome } = await trialReview({ body: BODY_QUOTING_NOTE });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    const report = outcome.report!;
    expect(report.baseline).toBe('unknown');

    // (a) The note, on desktop and on mobile: intended, with the matched item recorded.
    const notes = noteFindings(report);
    expect(notes.map((f) => f.viewport).sort()).toEqual(['desktop-1440', 'mobile-390']);
    for (const f of notes) {
      expect(f.classification).toBe('intended_change');
      expect(f.intentRef).toBe('I-3');
      expect(f.intentLink).toMatchObject({ method: 'text', intentItemId: 'I-3', quote: NOTE, proposer: null });
      expect(f.gate.rules).toContain('intent_text_link');
      // The classifier said otherwise; its label is recorded and overridden.
      expect(f.gate.proposed).toBe('unintended_change');
      expect(f.severity).toBe('info');
    }

    // (b) The hero content moved up by exactly the note's height (21.69px + 16px margin): the note's consequence.
    const moves = heroMoves(report);
    expect(moves).toHaveLength(2);
    for (const f of moves) {
      expect(f.observation.facts).toMatchObject({ dy: -SHIFT, dx: 0 });
      expect(f.classification).toBe('intended_change');
      expect(f.intentRef).toBe('I-3');
      const cause = notes.find((n) => n.viewport === f.viewport)!;
      expect(f.intentLink).toMatchObject({ method: 'consequence', cause: cause.observation.id });
      expect(f.gate.rules).toContain('consequence_of:' + cause.observation.id);
    }

    // (c) A section nothing in the pull request reaches or names, with production's commit unknown.
    const drift = marginDrift(report);
    expect(drift).toHaveLength(2);
    for (const f of drift) {
      expect(f.classification).toBe('inconclusive');
      expect(f.gate.rules).toContain('production_may_differ_from_base');
      expect(f.recommendedAction).toContain('readiness.buildIdPath');
    }
    // Nothing the trial filed as unintended remains so.
    expect(report.findings.filter((f) => f.classification === 'unintended_change')).toEqual([]);
    expect(report.conclusion).not.toBe('failure');
  });

  it('[CLASS-020] a verified model link classifies the note intended and names the model and the quote; an unverifiable one is refused and recorded', async () => {
    const linker = scriptedLinker((_req, text) => {
      // Finding ids as the request shows them, with the element each one is about.
      const entries = [...text.matchAll(/"findingId": "(F-\d+)",\n\s*"category": "[a-z]+",\n\s*"kind": "([a-z_]+)"/g)].map((m) => ({ id: m[1]!, kind: m[2]! }));
      const note = entries.find((e) => e.kind === 'added_element');
      const margin = entries.find((e) => e.kind === 'spacing_change');
      return {
        links: [
          ...(note ? [{ findingId: note.id, intentItemId: 'I-3', quote: "Adds a short note under the hero's Start mapping", elementRef: NOTE }] : []),
          // Not in any item: the model "quotes" what it would like the intent to say.
          ...(margin ? [{ findingId: margin.id, intentItemId: 'I-4', quote: 'The features section gets more space below it', elementRef: 'section' }] : []),
        ],
      };
    });
    const { outcome, engine } = await trialReview({ body: BODY_WITHOUT_NOTE, linker });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    const report = outcome.report!;
    // Every call is recorded in the spend ledger as call site `intent_link`, with the linker's model.
    const spend = (await engine.store.listSpend({ reviewId: outcome.reviewId })).filter((e) => e.purpose === 'intent_link');
    expect(spend.length).toBe(linker.requests.length);
    expect(spend.every((e) => e.model === 'scripted-linker' && e.category === 'model' && e.profile?.maxOutputTokens === 512)).toBe(true);

    // At most one call per scenario (one scenario per viewport here).
    const scenarios = new Set(report.findings.map((f) => f.observation.scenarioId));
    expect(linker.requests.length).toBeLessThanOrEqual(scenarios.size);
    expect(linker.requests.length).toBeGreaterThan(0);

    for (const f of noteFindings(report)) {
      expect(f.classification).toBe('intended_change');
      expect(f.intentLink).toMatchObject({ method: 'model', intentItemId: 'I-3', proposer: 'scripted-linker', quote: "Adds a short note under the hero's Start mapping" });
      expect(f.gate.rules).toContain('intent_link_verified');
    }
    // The move follows from the now intended note.
    for (const f of heroMoves(report)) expect(f.intentLink?.method).toBe('consequence');
    // The refused proposal decided nothing, and is on the report with its reason.
    for (const f of marginDrift(report)) expect(f.classification).toBe('inconclusive');
    const refused = (report.intentLinkProposals ?? []).filter((p) => !p.accepted);
    expect(refused.length).toBeGreaterThan(0);
    expect(refused.every((p) => p.reason === 'quote_not_in_intent_item' && p.model === 'scripted-linker')).toBe(true);
    expect((report.intentLinkProposals ?? []).filter((p) => p.accepted).length).toBe(2);
  });

  it('[CLASS-020] the linker sees only the differences the deterministic steps left unlinked', async () => {
    const linker = scriptedLinker(() => ({ links: [] }));
    const { outcome } = await trialReview({ body: BODY_QUOTING_NOTE, linker });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    const sent = linker.requests.map((r) => r.messages.flatMap((m) => m.content.map((c) => (c.type === 'text' ? c.text : ''))).join('\n')).join('\n');
    // The note and the move were linked deterministically; only the drifted margin is left to propose for.
    expect(sent).not.toContain('"kind": "added_element"');
    expect(sent).not.toContain('"kind": "layout_shift"');
    expect(sent).toContain('"kind": "spacing_change"');
  });

  it('[CLASS-020] budget exhausted: no linker call is made, the difference stays unlinked and an evidence gap records the skipped call', async () => {
    const linker = scriptedLinker(() => ({ links: [] }));
    const { outcome } = await trialReview({ body: BODY_WITHOUT_NOTE, linker, denyLinkerBudget: true });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    const report = outcome.report!;
    expect(linker.requests).toHaveLength(0);
    for (const f of noteFindings(report)) expect(f.classification).not.toBe('intended_change');
    const gaps = report.evidenceGaps.filter((g) => g.kind === 'model_io');
    expect(gaps.length).toBeGreaterThan(0);
    expect(gaps.every((g) => g.reason.includes('budget_exhausted'))).toBe(true);
    expect(report.intentLinkProposals ?? []).toEqual([]);
  });

  it('[CLASS-020] a linker call that is not needed or not configured is no evidence gap: without models, or without a linker, the review is not partial and its verdict is unchanged', async () => {
    const modelIoGaps = (r: ReviewReport) => r.evidenceGaps.filter((g) => g.kind === 'model_io');
    // No models at all.
    const none = (await trialReview({ body: BODY_WITHOUT_NOTE, noModels: true })).outcome.report!;
    expect(modelIoGaps(none)).toEqual([]);
    expect(none.partial).toBe(false);
    // A reasoning model, no linker configured.
    const without = (await trialReview({ body: BODY_WITHOUT_NOTE })).outcome.report!;
    expect(modelIoGaps(without)).toEqual([]);
    expect(without.partial).toBe(false);
    // A linker that proposes nothing changes nothing.
    const silent = scriptedLinker(() => ({ links: [] }));
    const withLinker = (await trialReview({ body: BODY_WITHOUT_NOTE, linker: silent })).outcome.report!;
    expect(silent.requests.length).toBeGreaterThan(0);
    expect(modelIoGaps(withLinker)).toEqual([]);
    expect({ partial: withLinker.partial, conclusion: withLinker.conclusion }).toEqual({ partial: without.partial, conclusion: without.conclusion });
    expect(withLinker.findings.map((f) => f.classification)).toEqual(without.findings.map((f) => f.classification));
    // Everything linked deterministically: the linker is not called, and there is no gap.
    const unused = scriptedLinker(() => ({ links: [] }));
    const quoted = (await trialReview({ body: BODY_QUOTING_NOTE, linker: unused })).outcome.report!;
    expect(modelIoGaps(quoted)).toEqual([]);
  });

  it('[CLASS-020] a linker provider that fails leaves the differences unlinked and records an evidence gap; a configured fallback answers instead', async () => {
    const down = downLinker();
    const failed = (await trialReview({ body: BODY_WITHOUT_NOTE, linker: down })).outcome;
    expect(failed.status, failed.reason).toBe('succeeded');
    const report = failed.report!;
    expect(down.requests.length).toBeGreaterThan(0);
    for (const f of noteFindings(report)) expect(f.classification).not.toBe('intended_change');
    const gaps = report.evidenceGaps.filter((g) => g.kind === 'model_io');
    expect(gaps.length).toBeGreaterThan(0);
    expect(gaps.every((g) => g.reason.includes('model_unavailable'))).toBe(true);
    expect(report.partial).toBe(true);

    // MODEL-011 for the linker: the fallback model answers, and the link names it as the proposer.
    const backup = scriptedLinker((_req, text) => {
      const note = [...text.matchAll(/"findingId": "(F-\d+)",\n\s*"category": "[a-z]+",\n\s*"kind": "added_element"/g)].map((m) => m[1]!);
      return { links: note.map((id) => ({ findingId: id, intentItemId: 'I-3', quote: "Adds a short note under the hero's Start mapping", elementRef: NOTE })) };
    }, 'backup-linker');
    const rescued = (await trialReview({ body: BODY_WITHOUT_NOTE, linker: downLinker(), linkerFallback: backup })).outcome.report!;
    expect(backup.requests.length).toBeGreaterThan(0);
    expect(rescued.evidenceGaps.filter((g) => g.kind === 'model_io')).toEqual([]);
    for (const f of noteFindings(rescued)) expect(f.intentLink).toMatchObject({ method: 'model', proposer: 'backup-linker' });
  });
});
