# Spec Delta

## ADDED Requirements

### Requirement: Exit code of a partial review
ID CLI-007. `review` SHALL exit with the code its printed report states, from one definition: 1 for findings at or above the failing threshold, 3 when no scenario was compared in both environments while planned scenarios exist or the review is partial, otherwise 0. A partial review that compared at least one scenario SHALL exit by its findings and SHALL say it is partial.

#### Scenario: Nothing compared
- **WHEN** no planned scenario ran in both environments
- **THEN** the report says "Exit code: 3" and the process exits 3

#### Scenario: A new page
- **WHEN** a pull request adds a route that production answers with 404, and the other routes compare without findings
- **THEN** the review is partial and exits 0

#### Scenario: Application files changed, nothing planned
- **WHEN** application files changed but no scenario could be planned for them
- **THEN** the review is partial, compared nothing, and exits 3
