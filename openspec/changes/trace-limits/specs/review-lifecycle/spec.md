# Spec Delta

## ADDED Requirements

### Requirement: Trace sampling per review
ID LIFE-016. `LANGFUSE_SAMPLE_RATE` (0 to 1, default 1) SHALL set the share of reviews exported; the others SHALL send no span and no score. The decision SHALL be a deterministic function of the review's trace id, so one review's spans and scores are all sent or all dropped in every invocation, and SHALL apply to Langfuse, OTLP and score export alike. An invalid value SHALL be treated as 1 and reported. `doctor` and the deployment SHALL show the effective rate.

#### Scenario: Half of the reviews
- **WHEN** the rate is 0.5 and a review's stages export spans from separate invocations and the review then sends its scores
- **THEN** either all of its spans and scores reach the destination or none do, and about half of the reviews are exported

#### Scenario: Invalid rate
- **WHEN** `LANGFUSE_SAMPLE_RATE` is `20%`
- **THEN** every review is exported, `doctor` reports an error naming the variable, and the deployment logs a warning and fails its deep health check

### Requirement: Trace content level
ID LIFE-017. `YOMORAI_TRACE_CONTENT` SHALL select what a trace carries: `full` (default) the redacted observations of LIFE-012; `metadata` only allowlisted fields (timings, model ids and parameters, token counts, cost, verdicts, labels, error codes) holding numbers or identifiers, under fixed-vocabulary span names, with no prompt, reply, page or pull-request text and no score comment. An unknown value SHALL be treated as `metadata` and reported. `doctor` and the deployment SHALL show the level.

#### Scenario: Metadata only
- **WHEN** a review whose repository retains model I/O in full is traced with `YOMORAI_TRACE_CONTENT=metadata`
- **THEN** every observation kind of the review is exported with its name, timing, model, usage, cost and labels, and no exported string contains prompt, reply, page or pull-request text

#### Scenario: Text in an allowlisted field
- **WHEN** an allowlisted field holds a sentence, a URL, a path or a word of page text (`Free_while_in_beta`) rather than one of Yomorai's identifiers, or a generation has an input or output
- **THEN** under `metadata` that value is not exported

#### Scenario: Scenario names and routes
- **WHEN** a scenario's name and id contain a route or a control's label
- **THEN** under `metadata` its spans are named from the fixed vocabulary (`tool:browser`) and the scenario id is exported only as an opaque hash

#### Scenario: Unknown level
- **WHEN** `YOMORAI_TRACE_CONTENT` is `metadata_only`
- **THEN** traces are exported as under `metadata` and `doctor` reports an error naming the variable

### Requirement: Trace export off
ID LIFE-018. When `YOMORAI_TRACE_CONTENT` is `none`, nothing SHALL be exported, neither spans nor scores, whatever destination is configured, and `doctor` and the deployment SHALL say that export is off.

#### Scenario: Keys kept, export off
- **WHEN** the Langfuse keys are set and `YOMORAI_TRACE_CONTENT` is `none`
- **THEN** no request is made to Langfuse for any review
