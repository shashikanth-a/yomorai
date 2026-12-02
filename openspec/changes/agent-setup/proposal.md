# Proposal: Agent setup, and every install path on the site

## Why

Coding agents are among Yomorai's main users, but setting it up still meant reading the docs. The site offered
only the `npx` commands and an MCP configuration to copy. The one-click installs, the GitHub Action and the
Docker image were only in the README.

## What changes

- `docs/agent-setup.md`: five short steps a coding agent follows. It asks the user for the production and preview
  addresses, configures Yomorai, adds the MCP server to itself, runs one review, and offers the GitHub Action,
  committing only on the user's yes. Served as Markdown at `/agent-setup.md` with the build's site URL, and in the
  docs at `/docs/agent-setup/`.
- A one-line prompt that points to it: under the hero's buttons, and in the install section with a copy button
  and "Open in Cursor".
- The install section becomes four panels: your coding agent (the prompt, Add to VS Code, Add to Cursor, the MCP
  configuration), your terminal (the `npx` commands), every pull request (the Action workflow and the Docker
  line), and your team (self-hosting). With JavaScript they are tabs (WAI-ARIA, keyboard operable); without it,
  all four show in order.
- The one-click buttons are the site's own links, not badge images, so the page still loads nothing from another
  origin (LAND-004).

## Impact

`apps/landing` and `docs/`. Adds LAND-009.
