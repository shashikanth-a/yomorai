# Spec Delta

## ADDED Requirements

### Requirement: Streaming comparison within CPU limits
ID VISUAL-006. Each scenario SHALL be compared as soon as both environments' evidence for it exists. Each image SHALL be decoded at most once per comparison and a difference mask encoded only when stored. On Cloudflare, pixel comparison SHALL run where it fits the per-step Worker CPU limit (in the browser or as WebAssembly, in steps bounded per scenario batch) and SHALL give the same results as the reference comparator on the golden fixtures.

#### Scenario: Early comparison
- **WHEN** scenario A's three executions have finished and scenario B's are still running
- **THEN** scenario A's comparison results are recorded before scenario B's executions finish

#### Scenario: Same verdicts everywhere
- **WHEN** the golden fixtures are compared with the in-browser or WebAssembly comparator
- **THEN** every observation equals the one produced by the reference comparator

#### Scenario: Crop near the top of a tall page
- **WHEN** a vision crop is cut from rows 0–939 of a 1440×10000 screenshot
- **THEN** only those rows are decompressed and reconstructed, and the crop's bytes equal those of cropping the whole decoded image; an interlaced image is decoded whole

### Requirement: Vision only where pixels add information
ID VISUAL-007. Only visual differences the DOM snapshots do not explain SHALL go to the vision model: one whose kind and every merged kind is a geometry change of a matched element (`layout_shift`, `size_change`, `spacing_change`, `document_size_change`) SHALL NOT. A difference seen identically by several scenarios SHALL be described once and attached to each. Each call SHALL describe one difference, within the role's bound (MODEL-007); a failed call leaves only its own difference undescribed.

#### Scenario: Footer moved
- **WHEN** the footer element moved 16px up and its size and spacing changed, and nothing else changed for it
- **THEN** no vision call is made for that difference

#### Scenario: Same overlay in two scenarios
- **WHEN** the visit and the navigation scenario of `/checkout` at `desktop-1440` both find the same overlay
- **THEN** one vision call describes it and both findings carry the description

#### Scenario: Overlay and pixel-only differences
- **WHEN** a review has an overlay and two pixel differences with no matched element
- **THEN** three vision calls are made, at most the role's bound at once, one difference each

#### Scenario: Calls do not wait for every crop
- **WHEN** seven differences go to the vision model
- **THEN** their evidence rows are read in one query, each screenshot and DOM snapshot once, and the first call starts before the last difference is cropped; descriptions are those of preparing them one by one

### Requirement: Vision enriches, never decides
ID VISUAL-008. Classification proposals and the gate (CLASS-003) SHALL NOT receive any output of the vision model; the classifier sees the deterministic observation, its evidence references and the intent only. Visual description SHALL run beside classification, off the path to the verdict, and its outcome SHALL NOT change any classification, severity, confidence, the partial flag or the conclusion; a failed or skipped description is reported as a note.

#### Scenario: Vision slower than classification
- **WHEN** classification finishes while two vision calls are still running
- **THEN** the verdict is published without waiting for them, and the descriptions are attached afterwards (LIFE-015)

#### Scenario: Vision fails
- **WHEN** every vision call fails with `model_unavailable`
- **THEN** the findings, the partial flag and the conclusion are those the review would have had with the descriptions, and the report carries a note that visual differences were not described
