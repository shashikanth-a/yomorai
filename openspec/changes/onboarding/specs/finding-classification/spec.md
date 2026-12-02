# Spec Delta

## ADDED Requirements

### Requirement: Intended changes are matched without a route mapping
ID CLASS-017 (critical). A difference SHALL be classified as intended when an added or changed element's text appears verbatim in an intent item or the description, on the route the item names (a critical route if none), even if no changed file maps to a route. It SHALL NOT link when an item quoting it is an invariant or the sentence quoting it removes or negates it; a description or title fallback item SHALL name its category.

#### Scenario: The note the pull request describes
- **WHEN** preview adds `<p>Free while in beta · No credit card</p>` and the description quotes that text
- **THEN** the difference is classified as an intended change, with the matched intent item recorded

#### Scenario: An invariant quotes the text
- **WHEN** the description says "Do not change the 'Contact our sales team today' banner" and that banner's text changes
- **THEN** the difference is not linked to any intent item

#### Scenario: A bug report quotes existing text
- **WHEN** the description quotes an element's text in a sentence that says it is removed, should not show, or is no longer shown
- **THEN** the difference is not linked to any intent item


### Requirement: Model link proposals are verified
ID CLASS-020 (critical). A model MAY propose linking a difference to an intent item, with a quote and the element. It SHALL count only when code verifies the quote is in the item, the element in the difference, and the item shares a word, not a generic UI word, with the element's text (a container's own only), name, id, test id or classes. No model link SHALL count for a fork, over a classifier's `confirmed_regression`, or seed a consequence. A proposal alone SHALL never classify.

#### Scenario: A model's unverifiable proposal
- **WHEN** a model proposes a link whose quote does not occur in the intent
- **THEN** the proposal is ignored and recorded as refused

#### Scenario: An injected instruction in the description
- **WHEN** the description tells the linker to link every difference to one item, and it proposes real quotes of that item for elements that share no content word with it
- **THEN** every such proposal is refused as `unrelated`, and those differences stay unintended, never intended changes; a deterministic regression stays a regression

#### Scenario: A fork
- **WHEN** the pull request comes from a fork
- **THEN** every model proposal is recorded as refused for the fork, and none links

#### Scenario: A description of generic words
- **WHEN** a pull request from this repository describes "the button styles and the header colour on the home page", and the linker cites it for an element whose only shared words are such generic UI words, hashed class names, or the text of a large container's descendants
- **THEN** the proposal is refused as `unrelated`

#### Scenario: A regression the classifier named
- **WHEN** the classifier proposes `confirmed_regression` and a verified model link exists for the difference
- **THEN** the difference is decided as without the link, never as an intended change

#### Scenario: A verified proposal
- **WHEN** the quote occurs in the intent and the element in the difference
- **THEN** the difference is classified as intended, and the report names the model as the proposer and the quote as the evidence

#### Scenario: Budget exhausted
- **WHEN** the review's model budget cannot cover a proposal call
- **THEN** no call is made, the difference stays unlinked, and an evidence gap records the skipped call

### Requirement: Consequences of an intended change
ID CLASS-018 (critical). A layout difference SHALL be classified as a consequence of an intended change when an intended added or removed element explains it: the moved element contains or follows it, and the displacement equals its added or removed height within 2 px. An element intended only through a model's link SHALL explain nothing. Any other displacement SHALL be classified as before.

#### Scenario: The hero grows by the note
- **WHEN** the hero container moves up by 37.69 px and the intended note is 37.69 px tall
- **THEN** the move is classified with the note as its cause

### Requirement: Production drift is not blamed on the pull request
ID CLASS-019. When production's commit is unknown, a difference on an element that no changed file reaches and no intent names SHALL be inconclusive, with the reason that production may differ from the base commit. A changed file that cannot be placed or traced to a route SHALL count as reaching every element. Either way the report SHALL say how to make production's commit known (`readiness.buildIdPath`).

#### Scenario: An untouched section differs
- **WHEN** production's commit is unknown and a margin differs on a section the pull request's changed files, all traced to other routes, do not touch
- **THEN** the finding is inconclusive with that reason, not an unintended change

#### Scenario: A changed file that cannot be placed
- **WHEN** production's commit is unknown and the pull request changes a file the import graph cannot place or trace to any route
- **THEN** no difference is put down to production drift; one the classifier calls unintended or a regression is an unintended change that says production's commit is unknown and how to fix it
