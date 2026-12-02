import { describe, expect, it } from 'vitest';
import { renderComment } from '@yomorai/reporting';
import { BODY_QUOTING_NOTE, trialReview } from './hero-note-trial.ts';

/**
 * GH-008 through the engine: a crop is served at an anonymous capability URL, so a scenario that ran signed in
 * (whose page shows logged-in content no mask is known to cover) never gets one; its findings keep their links.
 */
describe('comment crops of signed-in scenarios (GH-008)', () => {
  it('[GH-008] a scenario that ran with an authentication profile gets no crops; its findings keep their links', async () => {
    const open = (await trialReview({ body: BODY_QUOTING_NOTE, commentImages: true })).outcome;
    expect(open.status, open.reason).toBe('succeeded');
    // Anonymous: the findings shown in full get crops.
    expect((open.report!.commentImages ?? []).length).toBeGreaterThan(0);

    const signed = (await trialReview({ body: BODY_QUOTING_NOTE, commentImages: true, signedIn: true })).outcome;
    expect(signed.status, signed.reason).toBe('succeeded');
    const report = signed.report!;
    expect(report.scenarios.every((s) => s.authProfile === 'tester')).toBe(true);
    expect(report.findings.filter((f) => f.classification === 'unintended_change').length).toBeGreaterThan(0);
    expect(report.commentImages ?? []).toEqual([]);
    expect(renderComment(report)).not.toContain('![');
  });
});
