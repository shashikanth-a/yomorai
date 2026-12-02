# Spec Delta

## ADDED Requirements

### Requirement: Intent item provenance and quote
ID INTENT-007 (critical). Every intent item SHALL record its source (`title`, `description`, `diff`, `config` or `model`) and a verbatim supporting quote from the pull request (restrictive items may have none). A model SHALL NOT set the source and SHALL quote. The gate SHALL check that the quote occurs in one visible block of the pull request (INTENT-009); a model quote SHALL have at least 12 normalised characters. Stored items lacking them SHALL read as model-inferred, unquoted.

#### Scenario: Quote not in the pull request
- **WHEN** a model-inferred item quotes "the products page is allowed to throw" and the pull request contains no such text
- **THEN** the item justifies nothing and the gate records `intent_ref_quote_not_found`

#### Scenario: Hidden comment
- **WHEN** the quoted text appears only inside an HTML comment of the description
- **THEN** the quote is not found and the item justifies nothing

#### Scenario: Deterministic items record their origin
- **WHEN** the intent is built for a pull request titled "Tidy the cart summary" that edits `src/styles/cart.css`
- **THEN** the title item has source `title` and quote "Tidy the cart summary", and the style item has source `diff` and quote `src/styles/cart.css`

#### Scenario: Model invents what the author said
- **WHEN** a model returns "In-page scrolling becomes smooth" with basis `description` and the quote "Also makes in-page scrolling smooth", and the description says nothing about scrolling
- **THEN** the item is recorded with basis `inferred`, and the review comment does not show it as an intended change

#### Scenario: Model claims a deterministic source
- **WHEN** a model's intent output gives an item `source: "title"`
- **THEN** the output fails schema validation and is treated as invalid model output

### Requirement: Quoted intent from the model, with one repair
ID INTENT-008. The intent prompt SHALL ask for single-passage verbatim quotes, an author-quoted item per stated change naming its categories, components and routes, and no item for a change only the diff shows. A schema-valid reply with quotes the INTENT-007 check does not find SHALL be repaired once, with the previous reply and those quotes; the repaired reply is used unless it has more unfound quotes, and a failed repair keeps the first reply.

#### Scenario: Paraphrased quote repaired
- **WHEN** the first intent reply quotes the removed line "-  padding: var(--space-5) 0;" and the repair quotes "footer vertical padding goes from"
- **THEN** exactly one repair call is made, it carries the previous reply and names the unfound quote, and the repaired items are used

#### Scenario: Repair fails
- **WHEN** the repair reply is cut off or not valid JSON
- **THEN** the first reply is used and the review continues

### Requirement: Quote matching on visible blocks
ID INTENT-009 (critical). A quote SHALL be found only inside one block: the title, one paragraph, list item, heading, block quote or table row of the description (without HTML comments, struck-through text or markup), one label, one changed file path, or one run of added patch lines. Both sides SHALL be normalised only by NFKC, removing invisible format characters, case folding, punctuation and symbols to spaces, and collapsing whitespace; letters SHALL never be mapped to other letters.

#### Scenario: Normalised verbatim quote
- **WHEN** a model quotes "footer vertical padding goes from --space-5 (24px) to --space-6 (32px)" and the description says "- `src/styles/base.css`: footer vertical padding goes from `--space-5` (24px) to `--space-6` (32px)."
- **THEN** the quote is found in the description

#### Scenario: Removed line, fragments, invisible padding and homoglyphs
- **WHEN** a quote occurs only in a removed patch line, or only by joining the title to a sentence of the description, or reaches 12 characters only through zero-width characters, or uses Cyrillic letters that look like the Latin text of the description
- **THEN** the quote is not found and the item justifies nothing
