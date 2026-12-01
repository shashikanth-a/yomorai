# Spec Delta

## ADDED Requirements

### Requirement: Local dashboard
ID CLI-006. `yomorai serve` SHALL serve the local API and, when a built dashboard is available, the dashboard for the local data directory. It SHALL print a link that opens the dashboard signed in: the server exchanges the link's token for an HttpOnly cookie and drops it from the address. The npm package SHALL include the built dashboard.

#### Scenario: Installed from npm
- **WHEN** `yomorai serve` runs from the npm package after `yomorai init`
- **THEN** `/` serves the dashboard and the printed link opens it signed in

#### Scenario: No built dashboard
- **WHEN** no built dashboard is found
- **THEN** the API still starts and a note says the dashboard is not built and how to build it
