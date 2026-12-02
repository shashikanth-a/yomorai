# Spec Delta

## ADDED Requirements

### Requirement: Every way to install, on the site
ID LAND-009. The site SHALL offer every install path: a one-line setup prompt for coding agents, pointing at setup instructions served by the site (`/agent-setup.md`, from `docs/agent-setup.md`); one-click MCP installs for VS Code and Cursor; the MCP configuration; the terminal commands; the GitHub Action workflow; the Docker image; and self-hosting. Every snippet SHALL have a copy button. The instructions for agents SHALL tell them to ask the user before guessing addresses, committing or adding secrets. Grouped by who installs, the paths SHALL be keyboard-operable tabs with JavaScript and all visible without it.

#### Scenario: An agent is handed the prompt
- **WHEN** a user copies the setup prompt into a coding agent
- **THEN** the prompt names `/agent-setup.md` on this site, which is served as Markdown with this site's addresses

#### Scenario: Keyboard
- **WHEN** a keyboard user moves through the install tabs with the arrow keys
- **THEN** each tab shows its panel and hides the others

#### Scenario: No JavaScript
- **WHEN** the page loads without JavaScript
- **THEN** every install panel is visible
