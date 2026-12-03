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
11. **The verdict does not wait for test candidates (TESTGEN-005).** Measured live, generating test candidates took about 40 s and ran before the report and the publication, though candidates never affect the verdict and the comment no longer shows them. Test generation now runs after the verdict is published, as the stage after `publish`: the check run is completed and the comment posted first. The coordinator starts the stage only once the verdict is out and ends the review only once the stage has ended; a failure is recorded on the stage, never fails the review and is not retried. The stored report's count is updated afterwards, never by publishing again. On the Worker the stage is its own step after the verdict's, or after the final publication when performance held the verdict back.

## Impact

- **Code:**
  - `packages/reporting`: the comment, check and wording;
  - `packages/security`: `escapeMarkdown` gains a backslash mode; the default is unchanged;
  - `packages/analysis-dom`: `location.ts`;
  - `apps/worker`: the configuration check and the command reply use the same escaping;
  - `apps/landing`: the showcase's renderer reads `\&`; the evidence is re-rendered.
- **Code (TESTGEN-005):** `packages/schemas` (stage order), `packages/core` (coordinator: the stage after `publish`), `packages/engine` (pipeline stages 10 to 12), `apps/worker` (step order), `apps/web` (stage labels).
- **Formal:** rendering decides nothing: labels, verdicts and counts are computed exactly as before. `formal/execution/Execution.tla` models test generation after the verdict (TESTGEN-005): `GenerateTests` needs a published verdict, `Finish` needs it done, and a failed generation leaves the review running; invariants `TestsAfterVerdict`, `VerdictStands` and `FinishedAfterTests`, with `MC_bug_tests_first` and `MC_bug_tests_fail` as planted defects. The comment edit (LIFE-015) no longer ends the review by itself; `Finish` does.
- **Requirements:** adds GH-011 and TESTGEN-005. It refines GH-003 (how text is escaped, not whether) and GH-009 (what the reader sees) without changing them.
