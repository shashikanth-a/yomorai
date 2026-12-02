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
- **THEN** they appear only in Details, under "What Yomorai couldn't determine from the pull request, for its author to answer"

#### Scenario: Diagnostics with an audience
- **WHEN** the intent record marks uncertainty reasons and questions `internal` or `author` (INTENT-011)
- **THEN** the comment and the check show only the author's, say how many reasons about Yomorai's own analysis are left out, and the dashboard, HTML and JSON reports keep every one

#### Scenario: A model repeats the author question
- **WHEN** a model's question asks about the same undescribed files as a deterministic author question and shares at least half of the shorter question's topic words with it
- **THEN** only the deterministic question is shown

#### Scenario: Undescribed changes listed
- **WHEN** the intent record lists undescribed changes (INTENT-010)
- **THEN** "Also in this PR, not in the description" has one line per entry, its file paths in code, and the verdict counts those entries; items derived from the diff are not listed there, and a report without the list falls back to them

#### Scenario: Items Yomorai inferred
- **WHEN** an intent item comes from the diff rather than the author's text
- **THEN** "What this PR intends" labels it "From the diff", never "Intended change", and leaves it out when "Also in this PR" lists its files

#### Scenario: The DOM count of an intended addition
- **WHEN** a DOM count is intended as the aggregate of an intended addition (CLASS-021)
- **THEN** it has no line of its own and is not counted as a separate described change; its findings are listed with the addition's evidence as "DOM count", and a count whose addition is not among the intended changes says "It counts only the elements of an intended addition"

#### Scenario: The live trial
- **WHEN** the report of the live 0.0.4 trial is rendered
- **THEN** the comment and the check run pass the hygiene check, which finds every problem in the comment 0.0.4 posted; so does the same pull request reviewed by the engine as it is now

#### Scenario: Every check text
- **WHEN** a check is written for a waiting, queued, running, failed, cancelled, superseded, budget-exhausted, not-reviewed, unconfigured or misconfigured commit
- **THEN** its title and summary pass the same hygiene check
