# Spec Delta

## ADDED Requirements

### Requirement: Operator placement check
ID DEPLOYOPS-013. On Cloudflare, `GET /healthz/placement`, behind `SELFTEST_TOKEN` like `/healthz/deep`, SHALL report for the Worker, a Workflow step, a `BatchRunner` per hint, and a named repository's `RepoAgent` and `LedgerObject` the data centre each ran in and its measured round trips to D1 and R2, with the location hint in effect. It SHALL keep no probe Workflow instance it has read, read no customer data, return no secret, identifier or repository name, and never create an agent.

#### Scenario: Steps far from the data
- **WHEN** the operator calls `/healthz/placement?repository=owner/name` on a deployment whose D1 database is in APAC and whose repository agent was created in North America
- **THEN** the answer lists the agent's data centre and its round trip to D1 of over 200 ms, says that an existing object does not move, and is not ok; the Workflow step and the new batch runner are listed with their own data centres and round trips

#### Scenario: Unknown repository
- **WHEN** the named repository has no reviews on the deployment
- **THEN** the answer is 404 and no Durable Object is addressed

#### Scenario: What a probe reads
- **WHEN** a component is probed
- **THEN** it reads only the `colo` of the trace endpoint, D1's result metadata of `SELECT 1` and the absence of one R2 key, three times each; a failed probe is reported as failed and a time that was not measured is reported as missing, never as a number

#### Scenario: Far from the data
- **WHEN** a component's fastest round trip to D1 is over 50 ms, or its probe failed
- **THEN** the check answers `ok: false` with a note naming the component, its data centre and its round trip

### Requirement: Review work placed near its data
ID DEPLOYOPS-014. On Cloudflare, each review's Workflow instance and batch runners, and each repository agent and installation ledger, SHALL be created with a location hint: `YOMORAI_LOCATION_HINT` when valid, otherwise the region of D1's primary, kept per isolate once known and asked again after 30 s while unknown; with neither, without a hint as before. Existing objects keep their location, and their state SHALL NOT be moved or recreated.

#### Scenario: A review on a deployment whose agent is far from D1
- **WHEN** a review starts on a deployment whose D1 database is in APAC, whose repository agent was created in North America, and whose `YOMORAI_LOCATION_HINT` is empty
- **THEN** its Workflow instance and batch runners are created with the hint `apac`, so its steps' calls to D1 and R2 stay within the region, while the repository agent stays where it is with its reviews and approvals

#### Scenario: Hint set by the operator
- **WHEN** `YOMORAI_LOCATION_HINT` is `weur`
- **THEN** new objects are created with `weur` and D1 is not queried for its region

#### Scenario: Invalid hint or a replica
- **WHEN** `YOMORAI_LOCATION_HINT` is not a documented hint, or D1 says a read replica served the query
- **THEN** the variable is reported by the placement check and not used, and a replica's region is not used as a hint, nor kept: D1 is asked again after 30 s
