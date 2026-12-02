# Spec Delta

## ADDED Requirements

### Requirement: A waiting review is visible on the pull request
ID GH-006. When a review waits for a maintainer's approval, Yomorai SHALL say so in its single consolidated pull request comment, with the SHA, an Approve link to the review's page in the dashboard, and the `/yomorai approve <sha>` command. The check SHALL keep its approve button.

#### Scenario: A contributor's pull request
- **WHEN** a review is created in `pending_approval`
- **THEN** the pull request's comment names the SHA and links to the dashboard page where a maintainer can approve it

#### Scenario: Approved
- **WHEN** the review is approved and starts
- **THEN** the same comment is updated to say the review is running; no second comment is posted

### Requirement: The comment links to the review
ID GH-007. Links in the check and the comment SHALL use the configured dashboard URL, or the deployment's own origin when none is configured, so every published review links to its page and its evidence.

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
