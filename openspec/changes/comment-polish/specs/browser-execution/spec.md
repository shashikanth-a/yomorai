# Spec Delta

## ADDED Requirements

### Requirement: Production passes overlap, a gap apart
ID BROWSER-017. A scenario's second production pass (CLASS-010) SHALL start when its first pass has finished, or once the first pass has opened the route and one second has passed since its browser execution started, whichever comes first; never before its preview has finished (BROWSER-009, SCEN-008). A second pass started while the first runs SHALL be remembered for reuse only if the first was (STORE-006). The report SHALL not depend on when the second pass started.

#### Scenario: Slow production page
- **WHEN** a scenario's first production pass takes 3 seconds
- **THEN** its second pass starts 1 second after the first started, once the first has opened the route; the two run at the same time, and the report is the one the sequential order gives

#### Scenario: Fast production page
- **WHEN** a scenario's first production pass takes 400 ms
- **THEN** its second pass starts as soon as the first has finished

#### Scenario: Route missing in production
- **WHEN** the first pass's navigation fails after more than one second
- **THEN** no second pass is started, and the scenario is `preview_only`

#### Scenario: A browser that does not report its navigation
- **WHEN** the browser provider does not say when the first navigation has an outcome
- **THEN** the second pass starts after the first has finished
