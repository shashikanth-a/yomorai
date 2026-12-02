# Spec Delta

## ADDED Requirements

### Requirement: A waiting review is visible on the pull request
ID GH-006. When a review waits for a maintainer's approval, Yomorai SHALL say so in its single consolidated pull request comment, with the SHA, an Approve link to the review's page in the dashboard, the `/yomorai approve <sha>` command, and a task-list checkbox bound to the full head SHA. Ticking that checkbox (GitHub's `issue_comment` `edited` event, the box going from unticked to ticked) SHALL be an approval command by the event's sender for the SHA the box is bound to, validated exactly like `/yomorai approve <sha>` (live permission, self-approval, exact head); it SHALL be ignored when that SHA is no longer the head, when the comment is not this App's own, and when the edit was made by a bot (the App included). After a refused tick the comment SHALL be shown unticked again and the refusal explained. The check SHALL keep its approve button.

#### Scenario: A contributor's pull request
- **WHEN** a review is created in `pending_approval`
- **THEN** the pull request's comment names the SHA and links to the dashboard page where a maintainer can approve it

#### Scenario: Approved
- **WHEN** the review is approved and starts
- **THEN** the same comment is updated to say the review is running; no second comment is posted

#### Scenario: Approved from the checkbox
- **WHEN** a maintainer ticks the comment's approval checkbox for the current head
- **THEN** the review is approved for that SHA by that maintainer, as if they had commented `/yomorai approve <sha>`, and starts

#### Scenario: Checkbox ticked without permission or for an old commit
- **WHEN** someone without approver permission ticks the box, or a box for a SHA that is no longer the head is ticked, or the App edits its own comment
- **THEN** nothing is approved; a refusal is explained and the box shown unticked, and the other edits are ignored

### Requirement: The comment links to the review
ID GH-007. Links in the check and the comment SHALL use the configured dashboard URL, or the deployment's own origin when none is configured, so every published review links to its page (`/<repository>/reviews/<id>`) and its evidence. The deployment's own origin is the origin of the request being served (a signed webhook delivery or an authenticated API call); a review's workflow uses the origin of the request that started it.

#### Scenario: No DASHBOARD_URL
- **WHEN** `DASHBOARD_URL` is empty on a Worker served at `https://yomorai.example.workers.dev`
- **THEN** the comment links to `https://yomorai.example.workers.dev/<repository>/reviews/<id>`

### Requirement: Screenshots in the comment
ID GH-008. For each finding shown in the comment with visual evidence, the comment SHALL embed a production and a preview crop of the affected region, served by the deployment at a URL carrying an unguessable capability token that grants that one image and expires with the evidence. `report.commentImages: false` SHALL turn this off. Masked regions SHALL stay masked in the crops.

#### Scenario: A visual finding
- **WHEN** a finding has production and preview screenshots
- **THEN** the comment shows both crops side by side under the finding

#### Scenario: Turned off
- **WHEN** `report.commentImages` is false
- **THEN** the comment has links only
