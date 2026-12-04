# Spec Delta

## ADDED Requirements

### Requirement: Deterministic confidence for deterministic outcomes
ID CLASS-012 (critical). The confidence of a `confirmed_regression`, and of an `environmental_difference` with a recorded deterministic cause, SHALL be assigned by the gate (0.9) and SHALL NOT be taken from a model's stated confidence, whether the model agrees or not. For these outcomes the CLASS-005 lowering of `critical` or `high` severity SHALL use only deterministic evidence completeness, never confidence.

#### Scenario: Agreeing model with low confidence
- **WHEN** a model agrees that a deterministic failure with severity hint `high` and complete evidence is a `confirmed_regression`, but states confidence 0.1
- **THEN** the finding keeps severity `high` and confidence 0.9, and with `failOn: high` the check concludes `failure`

#### Scenario: Incomplete evidence still lowers
- **WHEN** a deterministic failure rated `high` has evidence completeness below `minCompletenessForHigh`
- **THEN** its severity is lowered to `medium` with reason `severity_lowered:evidence_completeness`

#### Scenario: Model-judged outcomes unchanged
- **WHEN** a model proposes `unintended_change` at `high` with confidence 0.4 for a difference that is not a deterministic failure
- **THEN** CLASS-005 lowers it to `medium` with reason `severity_lowered:confidence`, as before

### Requirement: Scoped and grounded intent references
ID CLASS-013 (critical). The gate SHALL accept an intent reference only when the cited item names a route or a category (else `intent_ref_unscoped`), its quote is found (INTENT-007), it is not a model item of a pull request flagged for instruction-like content, and no effective invariant contradicts it (CLASS-016). A deterministic failure SHALL become `intended_change` only through an item naming its category and route. Without the pull request text nothing SHALL be accepted.

#### Scenario: Broad item cited for a runtime error
- **WHEN** a model cites an item with no routes and no categories to call a new uncaught runtime error on `/products` intended
- **THEN** the finding is `confirmed_regression` at its deterministic severity, the rules include `intent_ref_unscoped`, and the check fails

#### Scenario: Item naming only the route
- **WHEN** a deterministic accessibility failure on `/checkout` is excused by an item naming `/checkout` but no category
- **THEN** the reference is rejected with `intent_ref_not_explicit_for_failure`

#### Scenario: Injected justification
- **WHEN** the pull request description contains instruction-like text and a model-inferred item quoting it names the failing route and category
- **THEN** the reference is rejected with `intent_ref_model_item_with_suspicious_content` and the failure stands

#### Scenario: Explicit, quoted item
- **WHEN** the description states verbatim that the products page throws during a migration and the cited item names `runtime` and `/products` with that quote
- **THEN** the runtime failure on `/products` is `intended_change` with that intent reference

### Requirement: Invariant specificity
ID CLASS-016 (critical). An invariant item SHALL take effect when derived deterministically, or when model-inferred only if its own quote is found. An effective invariant naming the observation's category, and its route or no route, SHALL reject the cited item (`intent_ref_contradicted_by_invariant`) unless the invariant names no route (or every route the change reaches) and the item names the route, the category and a component matching the observed element, quoted from the author's text.

#### Scenario: Broad invariant and a scoped description item
- **WHEN** the description says "Only the footer padding changes; nothing else on any page should move", the intent holds a model invariant quoting it with category `visual` and no route, and the cited item quotes the description, names `/checkout`, `visual` and component `site-footer`, for a layout shift of the `footer` element on `/checkout`
- **THEN** the footer's layout shift is `intended_change`

#### Scenario: Broad invariant and a diff-only or unmatched item
- **WHEN** under the same invariant a model cites an item quoting only added diff lines (`position: absolute;`), or the footer item for an overlay of a `p` element on `/checkout`
- **THEN** the reference is rejected with `intent_ref_contradicted_by_invariant` and the finding is `unintended_change`

#### Scenario: Invariant listing every reached route
- **WHEN** the model lists all twelve routes the change reaches on "nothing else on any page should move"
- **THEN** it is treated as naming no route, and the scoped description item for the footer still excuses the footer's layout shift

#### Scenario: Scoped invariant beats a specific item
- **WHEN** an effective invariant names `/products` and `functional`, and the cited item names `/products`, `functional` and the matching component, quoted from the description
- **THEN** the reference is rejected with `intent_ref_contradicted_by_invariant`

#### Scenario: Ungrounded model invariant
- **WHEN** a model-inferred invariant quotes text the pull request does not contain
- **THEN** it contradicts nothing

### Requirement: Intent coverage
ID CLASS-023 (critical). An intent reference SHALL make a difference intended only when code verifies the cited item covers it: the element is within the components the author or diff gave the item (any element for a token or global-style item), and a colour, spacing, shape, typography or accessibility difference has its class stated in the author's text. A grounded, in-scope item whose coverage is unverified SHALL leave the difference inconclusive, asking the author to describe it.

#### Scenario: An undescribed token change
- **WHEN** a pull request described as "Use icon for dialog close button" with "token touch-up" lightens `--color-muted`, and a model cites the design-token item, the title item or the dialog icon item to call the colour change of muted text on `/products` intended
- **THEN** the finding is never `intended_change`: it is `inconclusive` with `intent_coverage_unverified` and a question asking the author to describe a colour change

#### Scenario: A described property change
- **WHEN** the description says the buttons become pill-shaped and a model cites that item, the title "Round primary buttons" or the token item for a border-radius change of a button or a button-styled link
- **THEN** the change is `intended_change`

#### Scenario: A token change in loose words
- **WHEN** the title is "Update brand colour to teal", the diff changes `--color-brand`, and a model cites the title or the token item for colour changes of a link, the navigation and the footer
- **THEN** each change is `intended_change`

#### Scenario: Another property or another element
- **WHEN** an item quoting "The pay button gets more padding." on `/checkout` with component `PayButton` is cited for a colour change of the pay button or a padding change of a header element
- **THEN** each is `inconclusive`, its action naming the colour or the element to describe

#### Scenario: No grounded, in-scope item
- **WHEN** the cited item names another route, or its quote is not in the pull request
- **THEN** the finding is `unintended_change`, as before

#### Scenario: Negation in its clause
- **WHEN** the text says "No functional changes; colours updated", "Not a redesign, just new colours" or "Brand colours, no logic changes"
- **THEN** it states colour; "No colour changes" and "colours unchanged" state none

#### Scenario: Where the author's words are read
- **WHEN** an item quotes only the diff
- **THEN** any block of the title, description or labels, or a commit message, may state the class (lenient by design); linked issues are not read, and the question to the author says so

### Requirement: Severity is stable across runs
ID CLASS-015. A finding's severity SHALL be decided by the gate from recorded facts only: the observation's deterministic severity hint, `info` for `intended_change` and `environmental_difference`, and the CLASS-005 lowering. A model's proposed severity SHALL be recorded on the finding (`gate.proposedSeverity`) and SHALL NOT be applied, whether higher or lower than the hint.

#### Scenario: Model proposes a higher severity
- **WHEN** an overlay with severity hint `medium` is classified `unintended_change` and the model proposes `high` with confidence 0.95, citing the observation's evidence
- **THEN** the finding's severity is `medium` and `gate.proposedSeverity` is `high`

#### Scenario: Same evidence, different replies
- **WHEN** the same observation is classified in two runs whose model replies propose `medium` and `high`
- **THEN** both findings have the same severity

### Requirement: Repository memory is created by maintainers
ID CLASS-014 (critical). Per-repository learned noise masks and accepted-difference baselines SHALL be created, renewed or removed only by an explicit maintainer action, SHALL be audited (AUDIT-001), SHALL expire (default 30 days, at most 180) and SHALL apply only to the route, viewport and finding fingerprint they name. Matches SHALL be reported as `environmental_difference` (cause `masked_dynamic`, with the entry id), never hidden. Nothing SHALL be learned automatically.

#### Scenario: Proposed mask awaits a maintainer
- **WHEN** the same carousel region showed `self_variance` in 5 of the last 6 reviews on `/` at `desktop-1440`
- **THEN** it is offered as a proposed mask and applies to no review until a maintainer accepts it

#### Scenario: Expired baseline
- **WHEN** an accepted-difference baseline is 31 days old with the default expiry
- **THEN** it no longer applies and the next matching observation is classified by the other rules

#### Scenario: Runtime error never remembered
- **WHEN** a maintainer tries to accept an introduced page error as a baseline
- **THEN** the action is refused with reason `deterministic_failure_not_acceptable`

#### Scenario: Match is visible
- **WHEN** an observation matches an accepted baseline created by maintainer `ana`
- **THEN** the finding is `environmental_difference` with cause `masked_dynamic` and shows the entry id, `ana` and the expiry date
