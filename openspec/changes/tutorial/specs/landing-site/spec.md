# Spec Delta

## ADDED Requirements

### Requirement: Tutorial
ID LAND-008. The site SHALL publish a tutorial at `/tutorial/`, rendered from `docs/tutorial.md`. It SHALL cover installing, a first review, reading findings, the dashboard, intent, configuration, the GitHub Action, the MCP server and self-hosting, with a contents list that tracks the reader's position. Its outputs SHALL come from real runs; addresses in its commands are placeholders and say so. Like the landing page, it SHALL load nothing from another origin and meet WCAG 2.2 AA.

#### Scenario: A newcomer reads it
- **WHEN** someone opens `/tutorial/`
- **THEN** every chapter is listed in the contents, every image loads, and no request leaves the site

#### Scenario: The landing page links it
- **WHEN** someone reads the landing page's install section, the sitemap or `llms.txt`
- **THEN** each links to the tutorial
