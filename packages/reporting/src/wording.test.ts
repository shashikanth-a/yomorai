import { describe, expect, it } from 'vitest';
import { md, renderComment } from './index.ts';
import { activeMarkup, commentProblems, sampleFinding, sampleReport, withoutCode } from './testing.ts';
import { decodeEntities, describeObservation, plainAuthorText } from './wording.ts';

describe('author text as it reads (GH-011)', () => {
  it('[GH-011] decodes character references exactly once', () => {
    expect(decodeEntities('tsc -b &amp;&amp; vite build')).toBe('tsc -b && vite build');
    expect(decodeEntities('&amp;lt;b&amp;gt;')).toBe('&lt;b&gt;');
    expect(decodeEntities('beta&nbsp;&middot;&#183;&#xB7; &mdash; &hellip;')).toBe('beta ··· — …');
    // Unknown names and invalid code points are left as they are.
    expect(decodeEntities('&bogus; &#0; &#xD800; &#99999999;')).toBe('&bogus; &#0; &#xD800; &#99999999;');
  });

  it('[GH-011] strips emphasis, code ticks, links, images and tags from what the author wrote, keeping the words', () => {
    expect(plainAuthorText("Adds a short note under the hero's **Start mapping** and **How it works** buttons.")).toBe("Adds a short note under the hero's Start mapping and How it works buttons.");
    expect(plainAuthorText('__Bold__, *em*, _em_, ~~gone~~ and `npm run build`')).toBe('Bold, em, em, gone and npm run build');
    expect(plainAuthorText('See [the docs](https://example.com/docs) and ![a chart](https://x.example/c.png)')).toBe('See the docs and a chart');
    expect(plainAuthorText('Ref [link][1], <https://example.com/a> and <b>bold</b><br>')).toBe('Ref link, https://example.com/a and bold');
    expect(plainAuthorText('## Heading text')).toBe('Heading text');
    // Identifiers and arithmetic are not emphasis.
    expect(plainAuthorText('intent_ref_unscoped and snake_case_name stay; 2 * 3 * 4 = 24; price *5')).toBe('intent_ref_unscoped and snake_case_name stay; 2 * 3 * 4 = 24; price *5');
    expect(plainAuthorText('a &amp;&amp; b')).toBe('a && b');
  });

  it('[GH-011, GH-003] escapes with backslashes and decodes nothing: every & is literal, and hostile text stays inert', () => {
    expect(md('tsc -b && vite build')).toBe('tsc \\-b \\&\\& vite build');
    // `md` shows its text as given: a reference in it reads as written (decoding is `plainAuthorText`'s, once).
    expect(md('tsc -b &amp;&amp; vite build')).toBe('tsc \\-b \\&amp;\\&amp; vite build');
    expect(md(plainAuthorText('tsc -b &amp;&amp; vite build'))).toBe('tsc \\-b \\&\\& vite build');
    const hostile = [
      '@org/team <img src=x onerror=alert(1)>',
      '&lt;script&gt;alert(1)&lt;/script&gt;',
      '&#60;img src=x onerror=alert(1)&#62; &amp;#60;b&amp;#62;',
      '</details><details open><summary>x</summary>',
      '**[click](https://evil.example)** ![i](https://evil.example/a.png) <https://evil.example> www.evil.example',
      '\\<b>escaped backslash then tag\\\\<i>',
      '`` ` code `` @admin #12',
    ];
    for (const p of hostile) {
      for (const text of [md(p), md(plainAuthorText(p))]) {
        expect(activeMarkup(text), p).toEqual([]);
        // Every ampersand is escaped, so GitHub decodes no reference: it reads literally, as given.
        expect(text, p).not.toMatch(/(?<!\\)&/);
        expect(withoutCode(text), p).not.toMatch(/@[A-Za-z]/);
      }
    }
  });

  it('[GH-011, GH-003] a pull request quoting hostile and benign Markdown renders as plain words, with nothing active', () => {
    for (const quote of ["Adds a note under the hero's **Start mapping** button", '<img src=x onerror=alert(1)> **hi** @org/team [x](https://evil.example) &lt;b&gt;']) {
      const finding = sampleFinding({ classification: 'intended_change', severity: 'low', intentRef: 'I-1' });
      const report = sampleReport({
        conclusion: 'success',
        findings: [finding],
        intent: {
          ...sampleReport().intent!,
          items: [{ ...sampleReport().intent!.items[0]!, quote, statement: quote }],
          uncertainty: { level: 'medium', reasons: [quote], openQuestions: [quote + '?'] },
        },
      });
      const body = renderComment(report, { dashboardUrl: 'https://yomorai.example.com' });
      expect(activeMarkup(body, 'https://yomorai.example.com'), quote).toEqual([]);
      expect(commentProblems(body, { dashboard: true }), quote).toEqual([]);
      expect(body).not.toContain('\\*\\*');
    }
  });
});

describe('observations in words (GH-011)', () => {
  const HERO = 'Home › Section ("Map your codebase.")';
  it('[GH-011] names a moved element by its breadcrumb or its text, never by its tag', () => {
    expect(describeObservation('<div> moved 37.69px up', 'layout_shift', HERO + ' › content block (hero__content)')).toBe('The content block (hero__content) moved up about 38 px');
    expect(describeObservation('heading "Pricing" moved 24px down and 3px left', 'layout_shift', null)).toBe('The heading “Pricing” moved down 24 px and left 3 px');
    expect(describeObservation('<div> moved 12px down', 'layout_shift', null)).toBe('A block moved down 12 px');
    expect(describeObservation('<div> moved 12px down', 'layout_shift', HERO + ' › element')).toBe('A block moved down 12 px');
  });

  it('[GH-011] says an added or removed element appears in one deployment and not the other', () => {
    expect(describeObservation('p "Free while in beta · No credit card" is visible in preview and absent in production', 'added_element', null)).toBe(
      'The text “Free while in beta · No credit card” appears in preview and not in production',
    );
    expect(describeObservation('button "Pay" is visible in production and absent in preview', 'missing_element', null)).toBe('The button “Pay” is in production and missing from preview');
    expect(describeObservation('Control button "Pay" is present in production and absent in preview', 'missing_control', null)).toBe('The button “Pay” is in production and missing from preview');
    expect(describeObservation('<span> is visible in preview and absent in production', 'added_element', null)).toBe('An inline element appears in preview and not in production');
  });

  it('[GH-011] rewords size, style, visibility and element counts, and keeps merge notes', () => {
    expect(describeObservation('<div> changed size from 300×40 to 320×40', 'size_change', HERO + ' › card (pricing-card)')).toBe('The card (pricing-card) changed size from 300 × 40 to 320 × 40 px');
    expect(describeObservation('Spacing of <section> changed: margin-top 48px → 64.5px', 'spacing_change', 'Home › Section ("How it works") › list "Paste a role"')).toBe(
      'Spacing of the list “Paste a role” changed: margin-top 48px → 64.5px',
    );
    expect(describeObservation('li "Plans" is visible in production and hidden in preview', 'visibility_change', null)).toBe('The list item “Plans” is visible in production and hidden in preview');
    expect(describeObservation('0 non-semantic element(s) removed and 1 added in preview', 'structure_change', null)).toBe(
      'Preview has 1 more plain container element (no role or text of its own) than production',
    );
    expect(describeObservation('3 non-semantic element(s) removed and 0 added in preview', 'structure_change', null)).toBe(
      'Preview has 3 fewer plain container elements (no role or text of its own) than production',
    );
    expect(describeObservation('2 non-semantic element(s) removed and 5 added in preview', 'structure_change', null)).toBe(
      '5 plain container elements (no role or text of its own) added and 2 removed in preview',
    );
    expect(describeObservation('<div> moved 8px down (and 2 more elements with the same change)', 'layout_shift', null)).toBe('A block moved down 8 px (and 2 more elements with the same change)');
    expect(describeObservation('p "Free delivery." (position absolute) overlaps 1 control(s) in preview that it does not overlap in production', 'overlap', null)).toBe(
      'The text “Free delivery.” (absolute position) overlaps 1 control in preview but not in production',
    );
    expect(describeObservation('Text of [data-testid="now"] changed from "22:40:52" to "22:40:47"', 'text_change', null)).toBe('The text changed from “22:40:52” to “22:40:47”');
    expect(describeObservation('Pixels differ at 774,643 (32×11) with no structural difference accounting for it', 'pixel_change', null)).toBe(
      "A 32 × 11 px area looks different, and no change in the page's structure explains it",
    );
    // Anything else is left for `humanize`.
    expect(describeObservation('New console error in preview: boom', 'console_error', null)).toBe('New console error in preview: boom');
  });
});

describe('intent coverage in words (CLASS-023)', () => {
  it('[CLASS-023] a refusal names the property class with words the author could use, and the question to the author is the suggested action', () => {
    const action =
      "Say in the pull request whether this is intended: describe a colour change, e.g. 'colour', 'darker' or a hex value. Yomorai reads the title, the description, the labels and the commit messages, not linked issues.";
    const finding = sampleFinding({
      category: 'visual',
      classification: 'inconclusive',
      severity: 'low',
      intentRef: 'none',
      recommendedAction: action,
      gate: {
        proposed: 'intended_change',
        proposedSeverity: 'info',
        decided: 'inconclusive',
        decidedSeverity: 'low',
        rules: ['intent_ref_property_not_stated:colour', 'intent_coverage_unverified', 'proposal_overridden:intended_change'],
      },
    });
    const body = renderComment(sampleReport({ findings: [finding] }), { dashboardUrl: 'https://yomorai.example.com' });
    expect(body).toContain("the description doesn't mention a colour change — e.g. 'colour', 'darker', or a hex value");
    expect(body).toContain('not linked issues');
    expect(body).toContain("Yomorai couldn't confirm it: the description doesn't mention a colour change — e.g. 'colour', 'darker', or a hex value.");
  });
});
