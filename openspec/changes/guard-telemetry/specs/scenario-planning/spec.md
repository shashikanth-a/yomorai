# Spec Delta

## ADDED Requirements

### Requirement: Telemetry does not stop a step
ID SCEN-012 (critical). A guarded production request that is telemetry SHALL be blocked and recorded as SCEN-003 requires, but SHALL NOT stop its step under SCEN-008. Telemetry is a request to `/cdn-cgi/rum` on a production origin, or one matching the environment's `ignoredRequests`, and is never a navigation (a form submission included). Every other guarded request SHALL stop its step as before.

#### Scenario: Cloudflare Web Analytics
- **WHEN** a production page loads and its script sends `POST /cdn-cgi/rum` to the production origin
- **THEN** the request is blocked and recorded, never sent, and the visit is compared with preview

#### Scenario: A form post still stops the step
- **WHEN** a production step submits a form, even to a path listed in `ignoredRequests`
- **THEN** the step is blocked and the scenario continues in preview only, as before

#### Scenario: A beacon is not telemetry
- **WHEN** a production page sends a beacon not listed in `ignoredRequests`
- **THEN** the step that sent it is blocked, as before

#### Scenario: The preview's prediction
- **WHEN** the preview run sees only telemetry requests that production would guard
- **THEN** production is not told to stop before that step

### Requirement: The reason a scenario was not compared
ID SCEN-013. A scenario not compared because its production run failed or was blocked SHALL name the reason in the report, including the method and path of a request the production guard blocked.

#### Scenario: Blocked navigation
- **WHEN** the production guard blocks a request that stops a navigation step
- **THEN** the scenario's note names the request's method and path and that the production guard blocked it
