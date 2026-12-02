# Tasks

## 1. Telemetry (SCEN-012)

- [x] 1.1 `ignoredRequests` in the environment configuration (schema, defaults, docs, `init` template comment) (SCEN-012).
- [x] 1.2 The guard classifies telemetry: `/cdn-cgi/rum` on a production origin and `ignoredRequests`; never a navigation; beacons are not telemetry by default. Blocked and recorded, marked as telemetry (SCEN-012).
- [x] 1.3 The executor does not stop a step for a telemetry block; the preview's prediction applies the same rule (SCEN-012).
- [x] 1.4 Tests: guard unit tests; a browser e2e with an analytics xhr and an `ignoredRequests` fetch (the visit succeeds), a beacon and a form post to a listed path (the step stops) (SCEN-012).
- [x] 1.5 Audit: every guard block recorded; telemetry summarised once per execution (SCEN-012).
- [x] 1.6 Baseline cache key includes the production guard lists (key version 2) (SCEN-012).

## 2. Reasons (SCEN-013)

- [x] 2.1 The blocking request (method and path, redacted) in the step outcome, the guarded-step note (predicted stops say so) and the not-compared note; reasons printed in full by the terminal report (SCEN-013).
- [x] 2.2 Tests (SCEN-013).

## 3. Exit code (CLI-007)

- [x] 3.1 `exitCodeFor` is the one rule (3 when nothing was compared); the CLI exits with it; the Action words a finished review that compared nothing; docs corrected (CLI-007).
- [x] 3.2 Tests (CLI-007).
