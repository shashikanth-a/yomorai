# Spec Delta

## ADDED Requirements

### Requirement: Untouched only when outside the change's scope
ID SCEN-014. The planner SHALL list a known route as `not_affected` only when it lies outside the change's scope. A route inside the scope SHALL be planned for a visit; a global change (a stylesheet, design tokens, the application shell, configuration, or files the import graph cannot place) reaches every route. In-scope routes beyond the scenario limit SHALL be omitted by the limit, which makes the review partial (CLASS-007), never listed as untouched.

#### Scenario: A stylesheet change traced to no page
- **WHEN** a pull request changes a stylesheet, the import graph reaches no page, and the site has 4 known routes
- **THEN** all 4 routes are planned for a visit and none is listed as `not_affected`

#### Scenario: A scoped change
- **WHEN** the change's scope is `/terms` out of 4 known routes
- **THEN** `/terms` is visited and the other 3 are listed as `not_affected`

#### Scenario: More in-scope routes than the limit
- **WHEN** a global change reaches 12 routes and the scenario limit is 5
- **THEN** 5 are planned, the other 7 are omitted by the limit, and the review is partial

### Requirement: Interactions only where the change reaches
ID SCEN-015. On a page visited only because a stylesheet or design tokens may change how every page looks, the planner SHALL run the visit and SHALL list the scenarios derived from the page's links and controls as not run, with that reason; they run on pages the change reaches, critical pages and configured scenarios' pages. When any reason the change is global is code, configuration or an unplaceable module, they SHALL run on every visited page.

#### Scenario: A stylesheet change
- **WHEN** a pull request changes only a stylesheet, `/` is critical and `/terms` is not
- **THEN** both pages are visited, the menu scenario runs on `/`, and on `/terms` it is listed as not run

#### Scenario: A global change in code
- **WHEN** a pull request changes a stylesheet and `vite.config.ts`
- **THEN** the menu scenario runs on `/terms` as well
