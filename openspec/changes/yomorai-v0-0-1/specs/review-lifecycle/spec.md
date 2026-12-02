# Spec Delta

## Purpose

Governs how a review progresses from a triggering event to a published result: its states, stage transitions, durability, retries, cancellation, idempotency and the rule that stale results never publish.

## ADDED Requirements

### Requirement: Review is bound to an immutable target
ID LIFE-001 (critical). Every review SHALL be identified by repository, PR number, base SHA and head SHA, and these values SHALL NOT change after the review is created. A new head SHA SHALL create a new review; a re-run of a finished review creates another review of the same target (LIFE-019).

#### Scenario: New commit creates a new review
- **WHEN** a PR receives a push that changes its head SHA while a review for the previous SHA exists
- **THEN** a new review is created for the new head SHA and the previous review is marked superseded

### Requirement: Explicit review state machine
ID LIFE-002 (critical). A review SHALL be in exactly one of: `pending_approval`, `queued`, `running`, `awaiting_human_auth`, `succeeded`, `failed`, `cancelled`, `superseded`, `budget_exhausted`. Only transitions defined in the published state machine SHALL be permitted; terminal states SHALL be final.

#### Scenario: Illegal transition is rejected
- **WHEN** any component attempts to move a `cancelled` review to `running`
- **THEN** the transition is rejected, the state is unchanged and the attempt is recorded as an error

### Requirement: Stage-level status and observability
ID LIFE-003. Each review SHALL record per-stage status (`pending`, `running`, `succeeded`, `failed`, `skipped`), start and end time, attempt count and error code for each of the stages of the core workflow, and SHALL expose this progress to the dashboard, CLI and MCP.

#### Scenario: Stage failure is visible
- **WHEN** the deployment-discovery stage fails after its retries
- **THEN** the review shows that stage as `failed` with its error code and attempt count, and downstream stages as `skipped`

### Requirement: Idempotent event handling
ID LIFE-004 (critical). Duplicate, replayed or reordered GitHub deliveries SHALL NOT create duplicate reviews, duplicate executions or duplicate publications. Event handling SHALL be keyed by delivery ID and by review target.

#### Scenario: Duplicate webhook delivery
- **WHEN** the same webhook delivery is received twice
- **THEN** exactly one review exists and exactly one execution is started

#### Scenario: Out-of-order synchronize events
- **WHEN** an event for an older head SHA arrives after an event for a newer head SHA
- **THEN** no review is started for the older SHA

### Requirement: Bounded retries for transient failures
ID LIFE-005. Stages SHALL retry transient failures (network errors, provider 429/5xx, browser launch failures) with bounded exponential backoff and SHALL NOT retry permanent failures (authorization denied, invalid configuration, budget exhausted). Retried stages SHALL NOT duplicate side effects.

#### Scenario: Transient browser failure is retried
- **WHEN** browser launch fails with a provider rate-limit error on the first attempt and succeeds on the second
- **THEN** the stage succeeds with attempt count 2 and exactly one set of evidence is stored for it

### Requirement: Cancellation
ID LIFE-006 (critical). A maintainer, a superseding commit, PR closure or budget exhaustion SHALL be able to cancel a review. After cancellation is recorded, no new stage SHALL start, active browser sessions SHALL be closed, and no result SHALL be published as a completed review.

#### Scenario: PR closed mid-review
- **WHEN** a PR is closed while its review is executing browser scenarios
- **THEN** the review becomes `cancelled`, its browser sessions are closed, and no completed-review check is published

### Requirement: Stale results never publish
ID LIFE-007 (critical). A review result SHALL be published only if, at publication time, its head SHA equals the PR's current head SHA and the review is not cancelled or superseded.

#### Scenario: Head moved during review
- **WHEN** a review for SHA A finishes after the PR head has moved to SHA B
- **THEN** its result is stored as superseded and is not published as the PR's current review

### Requirement: Durable progress across restarts
ID LIFE-008. Completed stages SHALL NOT be re-executed when the orchestrator restarts, and a restart SHALL resume from the first incomplete stage.

#### Scenario: Orchestrator restart
- **WHEN** the orchestrator restarts after browser execution has completed but before classification
- **THEN** the review resumes at classification without re-running browser scenarios

### Requirement: Authenticated webhook intake
ID LIFE-009 (critical). Every GitHub webhook delivery SHALL be verified against the configured webhook secret using the `X-Hub-Signature-256` HMAC with constant-time comparison before any processing; deliveries with a missing or invalid signature SHALL be rejected with 401, cause no state change, and be logged (not audited: AUDIT-004).

#### Scenario: Forged delivery
- **WHEN** a request arrives at the webhook endpoint with an invalid signature
- **THEN** it is rejected with 401, no review is created or changed, nothing is stored, and the rejection is logged

#### Scenario: Forged delivery while a migration is pending
- **WHEN** a delivery with an invalid signature arrives while the database schema is behind the release
- **THEN** it is answered 401 for its signature, and only a correctly signed delivery is answered 503 `schema_out_of_date`

### Requirement: Review triggers
ID LIFE-010. A review SHALL be created when a PR is opened, reopened, marked ready for review or receives a new head commit, and when someone who may approve issues `/yomorai review` (AUTHZ-010). Repositories SHALL be able to restrict triggers by base branch, changed-path globs, labels and draft state; a PR that matches no trigger SHALL get no review, only the neutral "Not reviewed yet" check of GH-010.

#### Scenario: Path filter excludes PR
- **WHEN** triggers are limited to `apps/web/**` and a PR changes only `docs/**`
- **THEN** no review is created

#### Scenario: Draft PR
- **WHEN** draft PRs are excluded and a draft PR is opened
- **THEN** no review is created until the PR is marked ready for review

#### Scenario: `/yomorai review` by someone who may not approve
- **WHEN** someone below the approver threshold comments `/yomorai review`
- **THEN** nothing is created and one reply says who can start a review

### Requirement: Observability
ID LIFE-011. Every stage SHALL emit structured log events carrying review ID, stage, attempt, outcome and duration, with no secret values, and SHALL record counters and durations per stage and provider; a single trace ID SHALL link the webhook, the workflow, browser executions, model calls and publication of one review.

#### Scenario: Tracing a failed review
- **WHEN** an operator searches logs for a failed review's trace ID
- **THEN** events from intake through the failing stage are returned in order, each with stage, attempt and error code

### Requirement: Optional trace export
ID LIFE-012. When the operator configures a trace destination (Langfuse or any OTLP endpoint), each review SHALL be exported as one trace: the review as root, each stage as a child span, and browser executions, gate decisions and model generations nested under their stage. Exported content SHALL be redacted. With no destination configured nothing SHALL be exported, and an export failure SHALL NOT fail a review.

#### Scenario: Review trace in Langfuse
- **WHEN** a review completes with Langfuse keys configured
- **THEN** one trace exists for the review whose root has one child per executed stage, and each model call appears as a generation with its token usage under its stage

#### Scenario: No destination
- **WHEN** no trace destination is configured
- **THEN** no trace data leaves the deployment

#### Scenario: Destination unavailable
- **WHEN** the trace destination returns an error
- **THEN** the review completes normally and the export failure is logged
