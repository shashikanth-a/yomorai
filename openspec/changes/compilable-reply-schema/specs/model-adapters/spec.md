# Spec Delta

## ADDED Requirements

### Requirement: Reply schemas the provider can compile
ID MODEL-018. A JSON Schema sent as a `json_schema` response format SHALL contain no keyword combination that the grammar engines in use refuse to compile. The sent schema SHALL only widen the validation schema, and every reply SHALL still be validated against the full validation schema (MODEL-003).

#### Scenario: Combinations xgrammar refuses
- **WHEN** a reply schema contains a pattern or format with minLength or maxLength, an unknown format, multipleOf, uniqueItems, contains, minContains, maxContains, propertyNames or patternProperties combinations, or allOf with more than one branch
- **THEN** the schema sent to the model contains none of them: lengths, unknown formats, multipleOf, the array keywords and propertyNames are dropped, and a call site whose schema would still send a patternProperties combination or a multi-branch allOf fails the contract test

#### Scenario: A node without a type
- **WHEN** a reply schema node has no `type` (zod's `unrepresentable: 'any'`, or a bare node with keywords) and carries a pattern with minLength or maxLength, an unknown format, multipleOf, the array keywords or propertyNames
- **THEN** it is projected as a node of the type those keywords are about: the lengths are folded or dropped and the other keywords dropped, and `grammarProblems` reports it

#### Scenario: An id with a pattern and a length
- **WHEN** a classification reply schema has an id field with pattern `^[A-Za-z0-9_.:-]+$` and a length of 1 to 64
- **THEN** the schema sent to the model carries the pattern `^[A-Za-z0-9_.:-]{1,64}$` without minLength or maxLength, and Workers AI's gemma compiles it

#### Scenario: Validation is unchanged
- **WHEN** a model answers with an id of 65 characters or with characters outside the pattern
- **THEN** the reply is invalid output, as before, and is repaired or reported as `invalid_model_output`
