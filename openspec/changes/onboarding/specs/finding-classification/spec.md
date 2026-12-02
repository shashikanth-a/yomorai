# Spec Delta

## ADDED Requirements

### Requirement: Intended changes are matched without a route mapping
ID CLASS-017 (critical). A difference SHALL be classified as intended when deterministic evidence links it to an intent item, even if the changed files could not be linked to routes: the text of an added or changed element appears verbatim in an intent item or the pull request's description, on the route the intent names, or on a critical route when it names none.

#### Scenario: The note the pull request describes
- **WHEN** preview adds `<p>Free while in beta · No credit card</p>` and the description quotes that text
- **THEN** the difference is classified as an intended change, with the matched intent item recorded


### Requirement: Model link proposals are verified
ID CLASS-020 (critical). A model MAY propose a link from a difference to an intent item, with a verbatim quote from the intent and the element it refers to. The link SHALL count only after code verifies that the quote occurs in the intent and the element occurs in the difference; a proposal alone SHALL never classify a finding.

#### Scenario: A model's unverifiable proposal
- **WHEN** a model proposes a link whose quote does not occur in the intent
- **THEN** the proposal is ignored and recorded as refused

#### Scenario: A verified proposal
- **WHEN** the quote occurs in the intent and the element in the difference
- **THEN** the difference is classified as intended, and the report names the model as the proposer and the quote as the evidence

#### Scenario: Budget exhausted
- **WHEN** the review's model budget cannot cover a proposal call
- **THEN** no call is made, the difference stays unlinked, and an evidence gap records the skipped call

### Requirement: Consequences of an intended change
ID CLASS-018 (critical). A layout difference SHALL be classified as a consequence of an intended change when an intended added or removed element explains it: the moved element contains or follows the intended element, and the displacement equals the intended element's added or removed height within 2 px. Any other displacement SHALL be classified as before.

#### Scenario: The hero grows by the note
- **WHEN** the hero container moves up by 37.69 px and the intended note is 37.69 px tall
- **THEN** the move is classified with the note as its cause

### Requirement: Production drift is not blamed on the pull request
ID CLASS-019. When production's commit is unknown, a difference on an element that no changed file reaches and no intent names SHALL be classified as inconclusive, with the reason that production may differ from the base commit, and the report SHALL say how to make production's commit known (`readiness.buildIdPath`).

#### Scenario: An untouched section differs
- **WHEN** production's commit is unknown and a margin differs on a section the pull request does not touch
- **THEN** the finding is inconclusive with that reason, not an unintended change
