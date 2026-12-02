# Spec Delta

## ADDED Requirements

### Requirement: Every way to install, on the site
ID LAND-009. The site SHALL offer every install path, each snippet with a copy button: a one-line setup prompt for coding agents pointing at `/agent-setup.md` (served from `docs/agent-setup.md`), one-click MCP installs for VS Code and Cursor, the MCP configuration, the terminal commands, the GitHub Action workflow, the Docker image, and self-hosting.

#### Scenario: An agent is handed the prompt
- **WHEN** a user copies the setup prompt into a coding agent
- **THEN** the prompt names `/agent-setup.md` on this site, served as Markdown with this site's addresses
- **AND** the instructions tell the agent to ask the user before guessing addresses, committing, or adding a secret

#### Scenario: Keyboard
- **WHEN** a keyboard user moves through the install tabs with the arrow keys
- **THEN** each tab shows its panel and hides the others

#### Scenario: No JavaScript
- **WHEN** the page loads without JavaScript
- **THEN** every install panel is visible
