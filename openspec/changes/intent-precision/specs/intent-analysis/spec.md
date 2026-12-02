# Spec Delta

## ADDED Requirements

### Requirement: Undescribed changes
ID INTENT-010. The intent record SHALL list, by area and with a summary, the changed files the title, description and labels do not cover. A file SHALL be covered when the author's text names its path, a word of its file name, component, changed style selectors or changed package.json scripts or dependencies, or a route it reaches; a stylesheet also when a component changed with it is covered. Documentation and tests SHALL NOT be listed; model output SHALL NOT change the list.

#### Scenario: A build script the description leaves out
- **WHEN** a pull request described as adding a note under the hero changes the hero component and its stylesheet, changes the build script in package.json and adds `tools/build-id.mjs`
- **THEN** the undescribed changes list the build script and `tools/build-id.mjs` as build tooling, and neither the component nor the stylesheet

#### Scenario: A file the build script runs
- **WHEN** a changed package.json script runs a changed file outside the tooling folders
- **THEN** that file is listed with the build tooling change

#### Scenario: A diff-derived item
- **WHEN** the diff yields an expected visual change for a changed stylesheet of a described component
- **THEN** the item stays an intent item and the stylesheet is not listed as undescribed

#### Scenario: A stylesheet changed with a described component
- **WHEN** a stylesheet whose changed rules select classes the description does not name changes together with a component the description names
- **THEN** the stylesheet is not listed as undescribed

#### Scenario: A file named by its path
- **WHEN** the description says "`src/styles/base.css`: footer vertical padding goes from 24px to 32px" and the pull request changes `src/styles/base.css`
- **THEN** the stylesheet is not listed as undescribed, although "base" alone names nothing

#### Scenario: A model claims the change is described
- **WHEN** the model returns an item about the build script quoting the patch
- **THEN** the build script is still listed as undescribed

### Requirement: Audience of uncertainty diagnostics
ID INTENT-011. Every uncertainty reason and open question SHALL be recorded with its audience: `author` when the pull request's author can act on or answer it, `internal` when it concerns Yomorai's own analysis (routes reached, modules rendered, what could not be linked or resolved), whoever wrote it. Deterministic diagnostics SHALL be complete sentences. Each undescribed area SHALL add one question for the author, unless the pull request has no description.

#### Scenario: Unplaced files and a build script
- **WHEN** the changed files reach no route and the build script change is undescribed
- **THEN** the route reason and "Which pages render the changed modules?" are internal, and the question whether the build script change is meant to be part of the pull request is for the author

#### Scenario: A model's question about routes
- **WHEN** the model asks "Which routes render the changed modules?"
- **THEN** the question is recorded as internal
