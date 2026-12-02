# Proposal: Intent precision

## Why

The first review on the live deployment (a landing page; the pull request adds "Free while in beta · No credit card" under the hero buttons) read the pull request wrongly in three places:

- **"Also in this PR, not in the description" listed the described change.** The comment rendered every intent item derived from the diff as undescribed, so the stylesheet change that styles the note ("The appearance of HeroZoom is expected to change … following the change to stylesheets src/index.css") appeared there. The change the description really leaves out, package.json's build script and a new `tools/build-id.mjs`, appeared only as an uncertainty bullet written by the model.
- **The DOM count of the note was an unintended change.** "0 non-semantic element(s) removed and 1 added in preview" counts exactly the note the description asks for, which was intended; the count stayed `unintended_change · info`, and the counts line said "2 unintended changes" under a "Looks as intended" verdict.
- **Uncertainty diagnostics read like internal logs.** "Application files changed but no route could be linked to them", "Routes reached by the changed files is empty, so …" and "Which routes render the changed modules?" are about Yomorai's own analysis; the pull request's author can neither act on nor answer them, and they sat next to the one question the author can answer.

## What changes

1. **Undescribed changes (INTENT-010).** The intent record gets `undescribedChanges: {area, summary, files[]}[]`, derived deterministically: a changed file is described when the title, description or labels name it (a word of its file name, its component, a class or id its changed style rules select, a package.json script or dependency it changes) or a route it reaches; a stylesheet is also described when a component changed with it is described. Every other file that reaches the site, its build or its configuration is listed by area (`application`, `styles`, `tooling`, `dependencies`, `configuration`); documentation and tests never are. A file a changed package.json script runs belongs to that tooling change. Diff-derived items (the stylesheet's expected visual change) stay intent items; they are no longer what "not in the description" means. Model items neither add nor remove an entry. Each area gets one question for the author ("Are the change to the build script in package.json and the new file tools/build-id.mjs meant to be part of this pull request?"), except when there is no description at all.
2. **Audience of diagnostics (INTENT-011).** `uncertainty.diagnostics: {kind, text, audience, source}[]` lists every reason and open question, in order, with `audience: 'author' | 'internal'`. Deterministic entries have a fixed audience and are full sentences; the route one now reads "Yomorai could not trace the changed application files to any page, so it cannot tell which pages they change." A model's entry is `internal` when it talks about Yomorai's analysis (routes reached, modules rendered, the import graph, what could not be linked), else `author`. `reasons` and `openQuestions` are unchanged in meaning.
3. **Aggregate DOM counts (CLASS-021).** The DOM analysis records the paths of the elements a `structure_change` counts (`addedPaths`, `removedPaths`, at most 50 each). The count is intended, linked as `aggregate` to the item of its first element, when every counted element is recorded and is an intended added (or, removed, missing) element of the same route, viewport, scenario and checkpoint, or lies inside one; the intended element must not have been made intended by a model link (as for CLASS-018). Otherwise it is classified as before.

## Impact

Changed: `packages/schemas` (`IntentRecord.undescribedChanges`, `uncertainty.diagnostics`, `IntentLink.method: 'aggregate'`), `packages/intent` (`undescribed.ts`, the diagnostics), `packages/analysis-dom` (recorded paths), `packages/core` (`aggregateLinkFor`, rule `aggregate_of:<cause>`). The comment renderer (`packages/reporting`) reads the new fields separately.

Formal models: `formal/classification/IntentLink.tla`. The moved difference becomes a derived one: a layout shift or a DOM count (`derivedKind`), with `covered`, a new link kind `aggregate`, the invariant `AggregateNeedsIntendedElements`, `ConsequenceNotFromModelLink` extended to aggregates, and the bug configuration `IntentLink_MC_bug_aggregate.cfg`. The conformance test enumerates the count states too.

Requirements: adds INTENT-010, INTENT-011 and CLASS-021.
