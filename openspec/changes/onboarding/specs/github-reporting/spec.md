# Spec Delta

## ADDED Requirements

### Requirement: A waiting review is visible on the pull request
ID GH-006. When a review waits for a maintainer's approval, Yomorai SHALL say so in its single consolidated pull request comment, with the SHA, an Approve link to the review's dashboard page, the `/yomorai approve <sha>` command, and a checkbox bound to the full SHA. Ticking the checkbox SHALL be that command by the person who ticked it, validated the same way, and only on this App's own comment for the current head. The check SHALL keep its approve button.

#### Scenario: A contributor's pull request
- **WHEN** a review is created in `pending_approval`
- **THEN** the pull request's comment names the SHA and links to the dashboard page where a maintainer can approve it

#### Scenario: Approved
- **WHEN** the review is approved and starts
- **THEN** the same comment is updated to say the review is running; no second comment is posted

#### Scenario: Approved from the checkbox
- **WHEN** a maintainer ticks the comment's approval checkbox for the current head
- **THEN** the review is approved for that SHA by that maintainer, as if they had commented `/yomorai approve <sha>`, and starts

#### Scenario: Checkbox ticked without permission
- **WHEN** someone without approver permission, or the author without self-approval, ticks the box
- **THEN** nothing is approved; the refusal is explained as for the command and the comment shows the box unticked again

#### Scenario: Checkbox for an old commit, or an edit that is not a person's tick
- **WHEN** a box bound to a SHA that is no longer the head is ticked, or a bot (the App included) edits the comment, or the box is in a comment this App did not write
- **THEN** the edit is ignored and nothing is approved

### Requirement: The comment links to the review
ID GH-007. Links in the check and the comment SHALL use the configured dashboard URL, or the deployment's own origin when none is configured, so every published review links to its page (`/<repository>/reviews/<id>`) and its evidence. The deployment's own origin is the origin of the request being served (a signed webhook delivery or an authenticated API call); a review's workflow uses the origin of the request that started it.

#### Scenario: No DASHBOARD_URL
- **WHEN** `DASHBOARD_URL` is empty on a Worker served at `https://yomorai.example.workers.dev`
- **THEN** the comment links to `https://yomorai.example.workers.dev/<repository>/reviews/<id>`

### Requirement: Screenshots in the comment
ID GH-008. For at most 10 findings with visual evidence, the most severe unintended, regression or inconclusive ones, the comment SHALL embed production and preview crops of the region, masked regions masked, served at a URL whose unguessable token grants that one image until the evidence expires, cacheable for at most 5 minutes. A scenario run with an authentication profile SHALL get no crops. `report.commentImages: false` SHALL turn crops off.

#### Scenario: A visual finding
- **WHEN** a finding has production and preview screenshots
- **THEN** the comment shows both crops side by side under the finding

#### Scenario: Findings without crops
- **WHEN** a review has more than 10 such findings, or intended, environmental or informational findings
- **THEN** only the 10 most severe get crops, and the others are listed with links and no crops

#### Scenario: A signed-in scenario
- **WHEN** a finding comes from a scenario that ran with an authentication profile in either environment
- **THEN** the comment shows no crop for it, only links

#### Scenario: Turned off
- **WHEN** `report.commentImages` is false
- **THEN** the comment has links only

### Requirement: A comment a person can read
ID GH-009. The comment SHALL open with one verdict sentence that agrees with the counts and the check, then list what needs attention, what is as intended and what the PR changes without describing it, with details folded. A change seen on several viewports SHALL be one item, located as page › section › element and linked to that element on each deployment within the configured origins. Each model SHALL be named once.

#### Scenario: The trial's report
- **WHEN** an intended note and the content it pushed down are seen on desktop and mobile, an untouched section's spacing changed, and six routes were not planned
- **THEN** the comment says "Worth a look" once, lists the spacing change with its location and crops, lists the note and the shift as intended on desktop and mobile, and names the six routes on one line in the folded details

#### Scenario: Linking to the element
- **WHEN** a finding's element has text that occurs once on the captured page
- **THEN** its location links to the preview page with a text fragment for that text, an element added in preview links only to preview, and no link is made to an origin the configuration does not allow
