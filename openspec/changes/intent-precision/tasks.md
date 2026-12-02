# Tasks

## 1. Intent

- [x] 1.1 `undescribedChanges` on the intent record: coverage by the author's text (a path written out covers its file), a route it reaches, or (stylesheets) a described component changed with it; areas; files a changed script runs; documentation and tests left out (INTENT-010).
- [x] 1.2 `uncertainty.diagnostics` with audience and source; deterministic diagnostics as sentences; model diagnostics about the analysis marked internal; one author question per undescribed area (INTENT-011).

- [x] 1.3 Precision of coverage: a stylesheet follows only a described component that imports it, uses a class it changes or a token it changes; common code words name nothing; a file reaching several routes needs the route's path; negated clauses name nothing; a declaration counts the selectors of its enclosing rules (INTENT-010).
- [x] 1.4 A model diagnostic is internal only when it names no subject of the pull request (INTENT-011).
- [x] 1.5 A model item claiming the author's text that the author's text does not contain is recorded with basis `diff` or `inferred` (INTENT-007).

## 2. Classification

- [x] 2.1 DOM counts record the paths of the elements they count (CLASS-021).
- [x] 2.2 `aggregateLinkFor` in the link steps, seeded like a consequence; link method `aggregate`, rule `aggregate_of:<cause>` (CLASS-021).
- [x] 2.3 `formal/classification/IntentLink.tla`: derived kind, `covered`, `AggregateNeedsIntendedElements`, bug configuration; TLC green; conformance test extended (CLASS-021).

## 3. Tests

- [x] 3.2 The trial's scripted model returns only items its description supports; a separate case invents one (INTENT-007). A count from a truncated snapshot is never intended (CLASS-021).
- [x] 3.1 The live trial through the engine: undescribed build tooling, the DOM count intended, no unintended change, diagnostics with their audience (INTENT-010, INTENT-011, CLASS-021).
