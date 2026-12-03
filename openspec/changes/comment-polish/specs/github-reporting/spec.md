# Spec Delta

## ADDED Requirements

### Requirement: Comment and check texts read cleanly
ID GH-011. Text Yomorai writes to GitHub (the comment, every check run's title, summary and text, and the status comment) SHALL read as plain prose: author and model text without markup and decoded once; elements, times and places in words; finding ids only as links when a dashboard URL is known; a verdict nothing below contradicts; each thing said once; and a bounded length that keeps every finding. GH-003 SHALL still hold.

#### Scenario: Author Markdown in a quote
- **WHEN** the description says "Adds a note under the hero's **Start mapping** button" and a finding quotes it
- **THEN** the comment quotes "Adds a note under the hero's Start mapping button", with no asterisk or backslash shown

#### Scenario: A character reference in model text
- **WHEN** the intent analysis quotes `tsc -b &amp;&amp; vite build`
- **THEN** the comment shows `tsc -b && vite build` and its Markdown contains no `&amp;`

#### Scenario: A reference decoded only once
- **WHEN** a model writes `&amp;lt;b&amp;gt;` and a page's text reads `Fish &amp; Chips`
- **THEN** the comment shows the text `&lt;b&gt;` (never a `<b>` tag) and `Fish &amp; Chips` as the page had it, and a code span shows its text verbatim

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
- **WHEN** an unintended change is decided with severity `info`
- **THEN** it is labelled "Informational" in Details, counted as informational, and the verdict says an informational difference is listed

#### Scenario: An undecided difference of severity info
- **WHEN** a difference is inconclusive with severity `info`
- **THEN** it is listed under "Needs your attention" as inconclusive, never as "Informational", and the verdict is "Worth a look", never a green verdict saying nothing else needs a look

#### Scenario: Routes not checked
- **WHEN** routes the pull request does not touch are not planned because they are not critical
- **THEN** one line says "Not checked, because this pull request doesn't touch them and they aren't marked critical" and lists them

#### Scenario: The analysis's own questions
- **WHEN** the intent analysis records open questions
- **THEN** they appear only in Details, under "What Yomorai couldn't determine from the pull request, for its author to answer"

#### Scenario: Diagnostics with an audience
- **WHEN** the intent record marks uncertainty reasons and questions `internal` or `author` (INTENT-011)
- **THEN** the comment and the check show only the author's, count every reason and question left out in neutral words ("4 notes about how this review was analysed are in the dashboard"), show the uncertainty level with that count when no reason is left, and the dashboard, HTML and JSON reports keep every one

#### Scenario: A model repeats the author question
- **WHEN** a model's question asks about the same undescribed files as a deterministic author question, asks the same thing about them (whether they belong in the pull request), and shares at least 60% of the longer question's topic words with it, file paths and quoted text not counted
- **THEN** only the deterministic question is shown

#### Scenario: A model asks something else about the same file
- **WHEN** a model asks "Does package.json add a postinstall script?" next to the deterministic question whether the build-script change in `package.json` is meant to be part of the pull request
- **THEN** both questions are shown

#### Scenario: A model reason repeats an undescribed change
- **WHEN** a model's reason names the files of an entry of "Also in this PR" and says what that entry says
- **THEN** the reason is not shown again under the uncertainty

#### Scenario: A model note on an undescribed change says more
- **WHEN** a model's reason or question names the files of an entry of "Also in this PR" and also names another path, quotes text, or raises a concern of its own ("does it affect deployment?"), or is longer than 2,000 characters
- **THEN** it is shown; only a note that says no more than that the entry's files are undescribed, or asks only whether they belong, is left out

#### Scenario: A model clause rewritten
- **WHEN** a model's reason says "The computed list of routes reached by the changed files is empty, so …"
- **THEN** the comment rewrites the whole clause, subject included ("No route is reached by the changed files, so …"), never part of it ("The computed list of no route is …"), and leaves a clause it does not recognise as written

#### Scenario: An approximate number
- **WHEN** model text says "~37.69 px", "about ~38px" or "roughly 37.69px"
- **THEN** the comment says "about 38 px", "about 38 px" and "roughly 38 px": one hedge word, no "~" and no backslash; a tilde that is not an approximation ("HEAD~2", "version ~1.2.3", one in code) and a decimal inside a version ("v1.2.3px") are left as written

#### Scenario: A large pull request
- **WHEN** a pull request changes 2000 files its description doesn't mention and has findings that need attention
- **THEN** each line of "Also in this PR" lists at most six files and counts the rest, the section is shortened before any finding is left out, and every finding id is in the comment (RUNTIME-003)

#### Scenario: The AI disagrees on an intended change
- **WHEN** the AI proposed another label for a change the rules decided is intended
- **THEN** its line says so in the disagreement sentence, and an AI assessment that only restates the analysis's bookkeeping ("the changed files reach no route") is not shown

#### Scenario: The same AI text on many changes
- **WHEN** ten changes in a section carry the same AI assessment
- **THEN** it is written once and the others refer to the change that said it, and the evidence rows are labelled so no two read the same

#### Scenario: Elements by role
- **WHEN** an element has the role `contentinfo`, `banner`, `complementary` or `region`, or sits in an application's mount point `#root`
- **THEN** its location says footer, header, sidebar or section, and has no "Root" segment

#### Scenario: A change to the whole page after navigating
- **WHEN** a scenario starts on `/checkout`, navigates home, and the page's height changed
- **THEN** the change is placed on Home alone and links to the home page

#### Scenario: Times, coordinates and template notes
- **WHEN** a sign-in session expires at `2026-12-02T21:00:00.000Z`, a pixel difference was found at 774, 643, or a scenario's step 6 activates a destructive control
- **THEN** the texts say "2 Dec 2026, 21:00 UTC", name the area's size and location without coordinates, and say "step 6 would activate a destructive control, so it was not run in production"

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

#### Scenario: The check summary
- **WHEN** a partial review is published
- **THEN** the check run's summary carries the commit, the verdict, why the review is partial and the dashboard link, and no scenario or gap counts or cost, which stay in the details

#### Scenario: A model that could not be asked
- **WHEN** 2 intent link calls are refused by the provider
- **THEN** the review says 2 AI requests could not be made and the differences they concern were decided by the rules alone, never that evidence could not be captured

#### Scenario: A model that could not be asked about what does not affect the verdict
- **WHEN** the only AI requests that could not be made concern differences on a page and checkpoint where every difference is intended, environmental or informational
- **THEN** the review is not partial, the evidence gaps are still listed, and a note says the requests could not be made and that the differences they concern do not affect the verdict

#### Scenario: Run details on GitHub
- **WHEN** a review is published as a comment and a check run
- **THEN** their details end with every model that answered and what it was asked for (the intent linker included), configured ignore rules and masked regions when any applied, and each requested analysis that did not complete with its reason; cost and test candidates are only in the CLI, HTML and dashboard reports
