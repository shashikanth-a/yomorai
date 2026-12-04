# Tasks

## 1. Placement check

- [x] 1.1 `probeHere`: the data centre from the trace endpoint, timed round trips to D1 (`SELECT 1`, with its result metadata) and R2 (`head` of a key that never exists); failures reported, not timed (DEPLOYOPS-013).
- [x] 1.2 `placementCheck` and `GET /healthz/placement` behind `SELFTEST_TOKEN`: Worker, new batch runner, Workflow step; with a repository that has reviews, its agent and ledger and a Workflow started by the agent; no ids or names in the answer; no agent created for an unknown repository (DEPLOYOPS-013).
- [x] 1.3 `PlacementProbeWorkflow` (`yomorai-placement-probe`, binding `PLACEMENT_PROBE`), and `placementProbe` on `RepoAgent`, `LedgerObject` and `BatchRunner` (DEPLOYOPS-013).

## 2. Location hints

- [x] 2.1 `YOMORAI_LOCATION_HINT`, or else D1's `served_by_region` from the primary, read once per isolate; none when neither is known (DEPLOYOPS-014).
- [x] 2.2 Hinted stubs for `RepoAgent`, `LedgerObject` and `BatchRunner` everywhere they are addressed; the agent's Workflow binding creates instances with the hint (DEPLOYOPS-014).
- [x] 2.3 An unknown region is asked again after 30 s (a `first-primary` session where D1 offers one); the probe batch runner is one per hint, and each probe Workflow instance is deleted once read; the agent's environment keeps every binding (DEPLOYOPS-013, DEPLOYOPS-014).

## 3. Tests and docs

- [x] 3.1 Tests: hint parsing and derivation, the once-per-isolate read, hinted stubs and Workflow creation, the probe and the check's report (DEPLOYOPS-013, DEPLOYOPS-014).
- [x] 3.2 Docs: self-hosting placement and migration, the variable, the deploy package's binding description (DEPLOYOPS-013, DEPLOYOPS-014).
