# Spec Delta

## ADDED Requirements

### Requirement: Spend ledger
ID BUDGET-006 (critical). Every model call and other metered operation (browser seconds, runner time, Lighthouse, storage) SHALL produce an append-only, audited ledger entry: review, stage, purpose, provider, model, effort, provider-reported input, cached, output and reasoning tokens (or neurons), latency, status (`ok`, `truncated`, `refused`, `error`, `retried`), cache use and priced cost. Settlement (BUDGET-003) SHALL use these entries; a review's settled total SHALL equal their sum.

#### Scenario: Retried call
- **WHEN** a classification call is truncated and repaired once
- **THEN** the ledger holds two entries for it, `truncated` and `ok`, and the settled amount for that operation equals their sum

#### Scenario: Entries are not edited
- **WHEN** an entry is changed or removed in storage
- **THEN** audit verification detects it and the review's totals are reported as unverifiable

### Requirement: Dated price table
ID BUDGET-007 (critical). Costs SHALL be computed in integer micro-dollars from a dated, versioned price table (Workers AI per-model prices from the provider's pricing page; free daily allocations noted but not subtracted), rounding each entry up to the next micro-dollar, and each entry SHALL record the price table version used. A metered operation whose price is missing from the table SHALL NOT start, failing with `unpriced_operation`.

#### Scenario: Rounding
- **WHEN** a call uses 1,234 input tokens at $0.35 per million tokens
- **THEN** its input cost is 432 micro-dollars (431.9 rounded up)

#### Scenario: Unknown model price
- **WHEN** a repository configures a model that has no entry in the price table
- **THEN** no call to it is made and the review reports `unpriced_operation`

### Requirement: Spend visibility
ID BUDGET-008. Spend SHALL be shown per review (by category — models, browsers, performance runner, storage — and per model and stage, listing each model call) and per repository and installation by day and month, in the API, the dashboard (Spend page, per-review cost panel), the CLI (`yomorai review` summary, `yomorai spend`), MCP and an optional comment footer, each stating amounts are estimates at the dated price table and the provider's billing is authoritative.

#### Scenario: CLI summary
- **WHEN** `yomorai review` finishes
- **THEN** it prints the review's total and its per-category and per-model amounts, with the price table date and the estimate notice

#### Scenario: Entries priced by an older table
- **WHEN** a repository's spend for a month holds only entries priced by an earlier price table version than the current one
- **THEN** the view names that version and that version's date, not the current table's date

#### Scenario: Entries priced by several tables
- **WHEN** a view's entries were priced by two price table versions
- **THEN** it says the versions are mixed, names each, and gives each version's own date

#### Scenario: Comment footer off by default
- **WHEN** a repository has not enabled the cost footer
- **THEN** the pull-request comment contains no cost information

### Requirement: Cost on traces
ID BUDGET-009. Each model call's tokens and priced cost SHALL be exported on its tracing generation, so traces show cost per call, respecting the retention policy.

#### Scenario: Trace generation
- **WHEN** a classification call completes
- **THEN** its tracing generation carries the input, output and reasoning token counts and the priced cost in micro-dollars
