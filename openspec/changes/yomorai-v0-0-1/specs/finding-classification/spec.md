# Spec Delta

## Purpose

Turns observed differences into findings classified against PR intent, and guarantees that every classification is supported by collected evidence rather than model assertion.

## ADDED Requirements

### Requirement: Finding structure
ID CLASS-001. Every finding SHALL contain finding ID, category (visual, dom, accessibility, functional, performance, runtime), classification, severity (critical, high, medium, low, info), confidence (0–1), affected route, affected component (or `unknown`), intent reference (or `none`), production evidence references, preview evidence references, explanation, recommended action and evidence completeness.

#### Scenario: Schema enforcement
- **WHEN** a finding lacks preview evidence references
- **THEN** it fails validation and is not included in the report

### Requirement: Classification vocabulary
ID CLASS-002. Classification SHALL be one of `intended_change`, `confirmed_regression`, `unintended_change`, `environmental_difference`, `inconclusive`.

#### Scenario: Unknown label from model
- **WHEN** a model returns classification `probably_fine`
- **THEN** the finding is set to `inconclusive` and the model output is recorded as invalid

### Requirement: Deterministic gate on classifications
ID CLASS-003 (critical). After AI classification, a deterministic validator SHALL enforce: `confirmed_regression` requires complete comparable evidence from both environments and a deterministic observation; `intended_change` requires an intent reference; findings failing these rules SHALL be downgraded to `inconclusive` with the reason recorded.

#### Scenario: Inconclusive cannot become confirmed
- **WHEN** a model labels a difference `confirmed_regression` but production evidence is missing
- **THEN** the validator downgrades it to `inconclusive` with reason `incomplete_evidence`

### Requirement: Missing evidence is not a negative finding
ID CLASS-004 (critical). Absence of evidence (failed capture, skipped scenario, incomparable metric) SHALL NOT be reported as a regression or improvement; it SHALL be reported as an evidence gap.

#### Scenario: Screenshot capture failed
- **WHEN** preview screenshot capture failed for a checkpoint
- **THEN** the report shows an evidence gap for that checkpoint and no visual finding

### Requirement: Severity-proportional evidence
ID CLASS-005. Findings of severity `critical` or `high` SHALL require evidence completeness of at least the configured threshold (default 0.9) and confidence of at least 0.7; otherwise severity SHALL be lowered to `medium` with the reason recorded.

#### Scenario: Model tries to lower a severity
- **WHEN** a model proposes severity `info` for a deterministic failure whose analysis rated it `high`
- **THEN** the finding keeps severity `high`; a model can never lower the deterministic severity (nor raise it, CLASS-015)

#### Scenario: Weak critical finding
- **WHEN** a finding is rated critical with evidence completeness 0.5
- **THEN** its severity is lowered to medium and the reason is shown

### Requirement: Observation versus assessment
ID CLASS-006. Each finding SHALL separate deterministic observations from AI assessment, and SHALL record which model and prompt version produced the assessment.

#### Scenario: Finding provenance
- **WHEN** a finding is displayed in any surface
- **THEN** observations and AI assessment are visually and structurally distinct, with model ID shown

### Requirement: No claims without execution
ID CLASS-007 (critical). Reports SHALL NOT state that a scenario, test or check passed unless an execution record with a passing result exists for it.

#### Scenario: Skipped scenario in summary
- **WHEN** a scenario was skipped due to the scenario limit
- **THEN** the report lists it as skipped and never as passed

### Requirement: Explanations cite only collected evidence
ID CLASS-008 (critical). Every observation and evidence reference cited by a reasoning-model explanation SHALL resolve to stored evidence of the same review. A proposal containing an unresolved reference SHALL be discarded with reason `unsupported_explanation`, and the finding SHALL be decided as if no assessment existed: `confirmed_regression` only on a deterministic failure, otherwise `inconclusive`.

#### Scenario: Explanation cites a nonexistent console error
- **WHEN** an explanation cites an evidence ID that is not stored for the review
- **THEN** the proposal is discarded and, with no deterministic failure observed, the finding becomes `inconclusive`

### Requirement: Environmental differences need a recorded cause
ID CLASS-009. A difference SHALL be `environmental_difference` only with a deterministic cause recorded: `masked_dynamic` (masked dynamic region), `data_only` (text differs under identical structure), `self_variance` (differs between two runs of one environment) or `third_party_resource` (unexplained pixels on text in a font family served by a font or font-face sheet from another site, both environments loading its URL with other content). A production not matching the PR base is no such cause.

#### Scenario: Different seeded user name
- **WHEN** the only difference on a route is the text of a user-name element whose structure is identical in both environments
- **THEN** it is classified `environmental_difference` with cause `data_only`

#### Scenario: Font provider serves two versions
- **WHEN** production is stable, preview differs only in pixels no structural difference explains on text set in a family a font style sheet serves, and the two environments loaded that sheet's URL with different content
- **THEN** the difference is classified `environmental_difference` with cause `third_party_resource`, naming the file by host and path and noting it in the report; a changed element, an image or text in another font is still reported

#### Scenario: Model suggests environmental without cause
- **WHEN** a model proposes `environmental_difference` and no deterministic cause is recorded
- **THEN** the proposal is rejected and the difference is classified by the remaining rules

### Requirement: Unexplained differences
ID CLASS-011. A difference with complete evidence, an intent assessment that accepted no intent reference, and no environmental cause SHALL be `unintended_change`, or `confirmed_regression` when a deterministic failure is observed (failed interaction, introduced runtime error, new audit violation, or metric change beyond threshold and noise). Without any intent assessment, a difference that is not a deterministic failure SHALL be `inconclusive`.

#### Scenario: Unexplained layout change
- **WHEN** a footer moves 40px with complete evidence, no intent reference and no environmental cause
- **THEN** it is classified `unintended_change`

#### Scenario: New error with complete evidence
- **WHEN** preview throws an uncaught exception that production does not, with complete evidence and no intent reference
- **THEN** it is classified `confirmed_regression`

### Requirement: Same-environment noise baseline
ID CLASS-010. For each compared checkpoint, production SHALL be captured twice, and differences that also appear between the two production captures SHALL be treated as noise with cause `self_variance`, not as PR-caused differences.

#### Scenario: Rotating banner
- **WHEN** a banner differs between the two production captures and between production and preview
- **THEN** the banner difference is classified `environmental_difference` with cause `self_variance`
