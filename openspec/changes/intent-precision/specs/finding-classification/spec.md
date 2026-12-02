# Spec Delta

## ADDED Requirements

### Requirement: DOM counts made of intended elements
ID CLASS-021 (critical). A DOM count of elements removed and added SHALL be classified as intended, with the cause recorded, when every element it counts is recorded and is, or lies inside, an intended added (for a removed one, missing) element of the same route, viewport, scenario and checkpoint. An element intended only through a model's link SHALL explain nothing. Any other count SHALL be classified as before.

#### Scenario: The note counted
- **WHEN** the DOM count says "0 non-semantic element(s) removed and 1 added in preview" and the one element added is the intended note
- **THEN** the count is classified as an intended change with the note as its cause, and no unintended change remains

#### Scenario: More counted than recorded
- **WHEN** a count says more elements were added than it records paths for
- **THEN** the count is classified as before

#### Scenario: Something else counted too
- **WHEN** the same count also includes a hidden element added outside the hero
- **THEN** the count is classified as before

#### Scenario: A truncated snapshot
- **WHEN** the DOM snapshot of either environment was truncated, so the count's evidence is incomplete
- **THEN** the count is classified as before (inconclusive on incomplete evidence) and is not linked to the note
