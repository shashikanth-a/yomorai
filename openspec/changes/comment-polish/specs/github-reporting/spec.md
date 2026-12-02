# Spec Delta

## ADDED Requirements

### Requirement: Comment and check texts read cleanly
ID GH-011. Text Yomorai writes to GitHub (the comment, every check run's title, summary and text, and the status comment) SHALL read as plain prose: author and model text without its markup, character references decoded once and no escape shown; finding ids only as links to their evidence when a dashboard URL is known, and no intent id or internal rule name in sight; elements named by what they are; a verdict nothing below contradicts; each reason said once. GH-003 SHALL still hold.

#### Scenario: Author Markdown in a quote
- **WHEN** the description says "Adds a note under the hero's **Start mapping** button" and a finding quotes it
- **THEN** the comment quotes "Adds a note under the hero's Start mapping button", with no asterisk or backslash shown

#### Scenario: A character reference in model text
- **WHEN** the intent analysis quotes `tsc -b &amp;&amp; vite build`
- **THEN** the comment shows `tsc -b && vite build` and its Markdown contains no `&amp;`

#### Scenario: Hostile text
- **WHEN** a page title or the description contains tags, links, images, mentions or character references for them
- **THEN** each is shown as text and none is active

#### Scenario: Finding ids
- **WHEN** a change was seen on desktop and mobile and the dashboard URL is known
- **THEN** its findings are listed by its element as `[desktop F-002](…/findings/F-002) · [mobile F-005](…/findings/F-005)`, and every finding id appears in the comment

#### Scenario: An element without text or role
- **WHEN** a moved element has no text or role of its own and the class `hero__content`
- **THEN** its location ends with "content block (hero__content)" and the comment says "The content block (hero__content) moved up about 38 px"

#### Scenario: The verdict and what the pull request does not describe
- **WHEN** every visible change is intended and the pull request also changes its build tooling without saying so
- **THEN** the verdict counts the described changes, names no breadcrumb, and says the pull request also makes a change its description doesn't mention

#### Scenario: An informational difference under a green verdict
- **WHEN** a difference of severity `info` is neither intended nor environmental
- **THEN** it is labelled "Informational" in Details, counted as informational, and the verdict says an informational difference is listed

#### Scenario: Routes not checked
- **WHEN** routes the pull request does not touch are not planned because they are not critical
- **THEN** one line says "Not checked, because this pull request doesn't touch them and they aren't marked critical" and lists them

#### Scenario: The analysis's own questions
- **WHEN** the intent analysis records open questions
- **THEN** they appear only in Details, under "What Yomorai couldn't determine from the pull request"

#### Scenario: The live trial
- **WHEN** the report of the live 0.0.4 trial is rendered
- **THEN** the comment and the check run pass the hygiene check, which finds every problem in the comment 0.0.4 posted

#### Scenario: Every check text
- **WHEN** a check is written for a waiting, queued, running, failed, cancelled, superseded, budget-exhausted, not-reviewed, unconfigured or misconfigured commit
- **THEN** its title and summary pass the same hygiene check
