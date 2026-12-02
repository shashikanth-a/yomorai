/**
 * GH-009 through the engine: the hero note trial's review, with the DOM snapshots the engine captured. Each
 * finding carries the breadcrumb and element anchors the pipeline attaches from those snapshots, and the
 * rendered comment locates findings by a linked breadcrumb, never by a selector.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { renderComment } from '@yomorai/reporting';
import type { ReviewReport } from '@yomorai/schemas';
import { BODY_QUOTING_NOTE, trialReview } from './hero-note-trial.ts';

const NOTE_TEXT = 'Free while in beta · No credit card';
const FEATURES = 'Everything you need to understand a codebase';

/** The comment with every collapsed `<details>` block removed: what a reader sees without expanding anything. */
const visible = (comment: string) => comment.replace(/<details>[\s\S]*?<\/details>/g, '');

describe('breadcrumbs and anchors from the engine (GH-009)', () => {
  let report: ReviewReport;
  beforeAll(async () => {
    const { outcome } = await trialReview({ body: BODY_QUOTING_NOTE });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    report = outcome.report!;
  });

  it('[GH-009] every finding carries a breadcrumb location and element anchors from the DOM snapshots', () => {
    expect(report.findings.length).toBeGreaterThan(0);
    for (const f of report.findings) {
      expect(f.observation.location, f.id).toMatch(/^Home › /);
      // A breadcrumb names the page and section, never the selector.
      expect(f.observation.location, f.id).not.toContain(f.observation.selector ?? '/html');
      expect(f.observation.anchors, f.id).toBeDefined();
    }
    const notes = report.findings.filter((f) => f.observation.kind === 'added_element');
    expect(notes.length).toBe(2);
    for (const f of notes) {
      expect(f.observation.location).toBe(`Home › Section ("Map your codebase") › text "${NOTE_TEXT}"`);
      // Added: the element exists in preview only, anchored by its unique text there.
      expect(f.observation.anchors?.preview).toMatchObject({ text: NOTE_TEXT });
    }
    const spacing = report.findings.filter((f) => f.observation.kind === 'spacing_change');
    expect(spacing.length).toBe(2);
    for (const f of spacing) expect(f.observation.anchors).toMatchObject({ production: { text: FEATURES }, preview: { text: FEATURES } });
  });

  it('[GH-009] the comment links the breadcrumb to the element on each deployment and shows no selector outside the technical details', () => {
    const comment = renderComment(report);
    const shown = visible(comment);
    const fragment = '#:~:text=Everything%20you%20need%20to%20understand%20a%20codebase';
    expect(shown).toContain(`](https://preview.example.com/${fragment}) · [production](https://app.example.com/${fragment})`);
    expect(shown).toMatch(/\[Home › Main content \\\("Map your codebase"\\\) › element "Everything you need to understand a…"\]\(https:\/\/preview\.example\.com\//);
    expect(shown).toContain('](https://preview.example.com/#:~:text=Free%20while%20in%20beta%20%C2%B7%20No%20credit%20card)');
    for (const f of report.findings) if (f.observation.selector) expect(shown, f.id).not.toContain(f.observation.selector);
    expect(shown).not.toContain('/html[1]');
  });
});
