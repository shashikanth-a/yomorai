# Spec Delta

## ADDED Requirements

### Requirement: Undescribed changes
ID INTENT-010. The intent record SHALL list, by area and with a summary, the changed files the title, description and labels do not cover. A file SHALL be covered when what the author affirms names it (its path, file name, a distinctive word of its name, component, changed selectors, scripts or dependencies) or a route it reaches, or, for a stylesheet, when a covered component changed with it imports or uses it. Documentation and tests SHALL NOT be listed; model output SHALL NOT change the list.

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
- **WHEN** a stylesheet whose changed rules select classes the description does not name changes together with a component the description names, and the component imports the stylesheet or uses one of those classes
- **THEN** the stylesheet is not listed as undescribed

#### Scenario: An unrelated stylesheet changed with a described page
- **WHEN** a pull request titled "Add Pricing page" adds `src/Pricing.tsx` and also changes `src/styles/global.css`, which the page neither imports nor uses a changed class of
- **THEN** `src/styles/global.css` is listed as undescribed, and a stylesheet `src/Pricing.tsx` imports is not

#### Scenario: Common code words
- **WHEN** the description says "Shows the user avatar from the API data in the header" and the pull request changes `src/api/userService.ts`
- **THEN** the file is listed as undescribed

#### Scenario: A file reaching several routes
- **WHEN** a changed file reaches `/about` and `/team` and the description says "about" but never "/about"
- **THEN** the file is listed as undescribed; with "Fixes the heading on /about" it is not, and "/about-us" does not name `/about`

#### Scenario: What the change does not touch
- **WHEN** the description says "Moves the hero links. It doesn't touch the site footer." and the pull request changes `src/SiteFooter.tsx`
- **THEN** the file is listed as undescribed

#### Scenario: A declaration-only style change
- **WHEN** a stylesheet hunk `@@ -334,7 +334,7 @@ .pricing-banner {` changes only the rule's padding and the description mentions the pricing banner
- **THEN** the change selects `.pricing-banner` and the stylesheet is not listed as undescribed; a changed colour such as `#fff` selects nothing

#### Scenario: A file named by its path
- **WHEN** the description says "`src/styles/base.css`: footer vertical padding goes from 24px to 32px" and the pull request changes `src/styles/base.css`
- **THEN** the stylesheet is not listed as undescribed, although "base" alone names nothing

#### Scenario: A model claims the change is described
- **WHEN** the model returns an item about the build script quoting the patch
- **THEN** the build script is still listed as undescribed

### Requirement: Audience of uncertainty diagnostics
ID INTENT-011. Every uncertainty reason and open question SHALL carry its audience: `internal` when solely about Yomorai's own analysis, either only asking which route or page renders, mounts, imports or includes a short code-like component, module or file name, or naming no subject of the pull request; else `author`, whoever wrote it. Deterministic diagnostics SHALL be complete sentences. Each undescribed area SHALL add one question for the author, unless the pull request has no description.

#### Scenario: Unplaced files and a build script
- **WHEN** the changed files reach no route and the build script change is undescribed
- **THEN** the route reason and "Which pages render the changed modules?" are internal, and the question whether the build script change is meant to be part of the pull request is for the author

#### Scenario: A model's question about routes
- **WHEN** the model asks "Which routes render the changed modules?"
- **THEN** the question is recorded as internal

#### Scenario: A model's question about which route renders a component
- **WHEN** the model asks "Which known route renders the Hero component containing hero__badge (likely "/")?", "Which page renders src/components/Hero.tsx?" or "What route is the Pricing component mounted on?"
- **THEN** each is recorded as internal, although each names a component or file

#### Scenario: A model's question about where the author wants a component
- **WHEN** the model asks "Which page should show the new Banner component?"
- **THEN** the question is recorded for the author

#### Scenario: A model's question that mixes the mapping with the product
- **WHEN** the model asks "Which route renders the checkout form, and does it still validate the card number?"
- **THEN** the question is recorded for the author

#### Scenario: A concern phrased as a mapping question
- **WHEN** the model asks "Which route renders the login form without authentication?" or "Which page renders the Banner for signed-out users?"
- **THEN** each is recorded for the author

#### Scenario: A phrasing the rule does not know
- **WHEN** the model asks "Where does the Hero component show up?"
- **THEN** the question is recorded for the author

#### Scenario: A model's sentence about the analysis that names the change
- **WHEN** the model writes "No route for /login enforces auth.", "Affected routes may include the checkout flow, which the description does not mention." or "The change removes deterministic rate limiting from the sign-up form."
- **THEN** each is recorded for the author
