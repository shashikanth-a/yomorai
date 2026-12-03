# Proposal: A comment without rough edges

## Why

A maintainer read the comment a live deployment (0.0.4) posted on a real pull request, as the person it is for. It was correct and still hard to read:

- **Author text shown as markup.** The description's quote read `\*\*Start mapping\*\*`: the author's Markdown bold, escaped and shown literally. An intent question quoting the build script read `&amp;&amp;`: a character reference escaped a second time.
- **Ids no one can use.** "Technical details: Findings, in order: `F-001`, `F-004` · `F-002`, `F-005`" listed ids the comment never shows anywhere else. The intent list started every line with `I-1` … `I-5`.
- **Vague locations.** "Home › Section ("Map your codebase.") › element": the last part names nothing.
- **Tag names as words.** "Div element moved about 38 px up"; "P "Free while in beta · No credit card" is visible in preview and absent in production".
- **A crammed verdict that contradicts the page.** The verdict packed both breadcrumbs into parentheses and said "nothing else changed visibly", above "Also in this PR, not in the description" listing a change.
- **Two words for one thing.** "Minor differences are listed under Details" pointed to an entry labelled "▲ Unintended change · Info", and the counts said "2 unintended changes" under a ✅.
- **Said twice.** "Not planned (the pull request does not affect this route): … — the pull request does not affect this route and it is not configured as critical".
- **Questions for the wrong person.** "Open question: Which routes render the changed modules?" is the analysis talking to itself, shown as if asked of the reader.

## What changes

1. **Author and model text reads as written (GH-011).** Before escaping, quoted author and model text loses its Markdown (emphasis, code ticks, link and image syntax) and HTML tags, keeping the words; character references are decoded exactly once. Escaping then happens once, with backslashes (`\&`, `\<`), so the Markdown carries no character reference and GitHub renders the characters themselves. GH-003 holds: no tag, link, image, mention or auto-link survives.
2. **Ids are links.** Each change's findings are listed by the element and linked to their evidence in the dashboard, one link per viewport (`[desktop F-002](…)`). Without a dashboard URL the ids stay plain labels in the folded details. Intent items are listed by kind, without ids.
3. **Locations name the element (GH-011).** An element without text or role of its own is named by a class or id that says what it is ("content block (hero__content)"), else by the text it holds ("block containing "Start mapping""), else "empty block"; never a bare "element". Section, navigation and other semantic tags are named by what they are.
4. **Observations in words.** The comment rephrases the analysis's summaries: "The content block (hero__content) moved up about 38 px"; "The text “Free while in beta · No credit card” appears in preview and not in production". The analysis keeps its own format, which other consumers read.
5. **One honest verdict sentence.** It counts the described changes instead of listing breadcrumbs, says what the pull request also changes without describing it, and says "nothing else changed on the page views compared" only when nothing else did.
6. **Informational is one word.** A difference of severity `info` that is neither intended nor environmental is labelled "Informational" wherever it appears and counted apart, so a ✅ never sits above a count of unintended changes it does not explain. The rule holds however the finding is classified.
7. **Each reason once.** A note that restates a status label's reason replaces it; routes the pull request does not touch are listed once: "Not checked, because this pull request doesn't touch them and they aren't marked critical".
8. **The analysis's questions are labelled as such.** They are listed under "What Yomorai couldn't determine from the pull request, for its author to answer", inside Details. With the intent record's diagnostics (INTENT-011), only those for the author are shown there; a model question that repeats a deterministic one about the same undescribed files is dropped, and reasons about Yomorai's own analysis are counted, not shown (the dashboard and full reports keep them).
9. **A hygiene check for every text Yomorai writes.** `commentProblems(markdown)` (reporting's test utilities) finds each of the problems above and more: entities or escaped formatting that show literally, ids outside links, internal rule names in sight, tag names used as words, words cut before an ellipsis, an AI assessment that contradicts the label without the disagreement sentence, a verdict contradicted below it, empty sections and repeated reasons. It runs over the reconstructed live trial, the landing showcase and synthetic reviews of every shape, and over the check run's title, summary and text and the waiting, not-reviewed, unconfigured, configuration and superseded check texts.
10. **The intent record's precision, read (INTENT-010, CLASS-021).** "Also in this PR, not in the description" lists the record's undescribed changes, file paths in code, and the verdict counts them; diff-derived intent items are labelled "From the diff" in "What this PR intends", never "Intended change". A DOM count intended as the aggregate of an addition is shown on that addition's line, with its findings in the addition's evidence links, not as a described change of its own.
11. **The two production passes overlap (BROWSER-017).** A live review spent about 40 s per batch although each browser step took 1–3 s, because preview, production pass 1 and production pass 2 ran strictly one after another. Pass 2 now starts when pass 1 has finished, or once pass 1 has opened the route and 1 s has passed since it started, whichever comes first. The browser reports the outcome of the first navigation as soon as it has one (`onNavigated` on the execution request), so pass 2 never runs where pass 1 could not open the route, and a provider that does not report it keeps the sequential order. This revises the choice recorded in review-speed-and-hardening's design (D4), which kept pass 2 after pass 1 so that self-variance means variance over time (CLASS-010). The trade-off, stated plainly: the two captures are still ordered in time, but they are now at least 1 s apart (or pass 1's whole duration apart, when that is shorter) instead of pass 1's whole duration apart. Content that changes every second still differs between them, while content that changes more slowly than the gap is less often caught as self-variance. Production still never starts before its own preview (BROWSER-009, SCEN-008). Any step can be the one the preview shows to send a guarded request (a page that posts on load marks its navigation), so no scenario can be shown safe in advance.

## Impact

- **Code:**
  - `packages/reporting`: the comment, check and wording;
  - `packages/security`: `escapeMarkdown` gains a backslash mode; the default is unchanged;
  - `packages/analysis-dom`: `location.ts`;
  - `apps/worker`: the configuration check and the command reply use the same escaping;
  - `apps/landing`: the showcase's renderer reads `\&`; the evidence is re-rendered.
  - `packages/engine`: production pass 2's start in the execution pool; `packages/core` and `packages/browser`: the execution request's optional `onNavigated`, called once the first navigation has an outcome (BROWSER-017).
- **Formal:** none. Rendering decides nothing: labels, verdicts and counts are computed exactly as before.
- **Formal (BROWSER-017):** none. The execution and isolation models do not order executions within a review, and every execution still gets a fresh context.
- **Requirements:** adds BROWSER-017, which refines BROWSER-009 and CLASS-010's timing without changing what they compare. Adds GH-011. It refines GH-003 (how text is escaped, not whether) and GH-009 (what the reader sees) without changing them.
