# Spec Delta

## ADDED Requirements

### Requirement: An unconfigured repository says what to do
ID DEPLOYOPS-011. A pull request in an installed repository with no configuration SHALL get one neutral check that says so, carries a suggested `yomorai.config.yaml` built only from the repository's homepage and its recent GitHub deployments (with their environment names), and links to the dashboard's configuration page. Yomorai SHALL NOT start a review, commit to the repository, read the environments API, or need a new App permission for it.

#### Scenario: First pull request after installing
- **WHEN** the App was just installed on a repository without configuration and a pull request is opened
- **THEN** a neutral check appears with the suggested configuration, built from the repository's homepage and its recent GitHub deployments, including their environment names (the environments API is not read, so no new permission is needed), with unknown values as marked placeholders

#### Scenario: Configured later
- **WHEN** the configuration is added to the default branch and a new commit is pushed
- **THEN** the review proceeds as for any configured repository

### Requirement: Generated and checked deploy configuration
ID DEPLOYOPS-012. `yomorai deploy-config` SHALL write the deployment's Wrangler configuration from the committed `wrangler.jsonc` and a local file of deployment values, and `yomorai doctor` SHALL report every difference in routing (`run_worker_first`), bindings and Durable Object migrations between a deployment's configuration and what the template requires.

#### Scenario: A route added in a release
- **WHEN** a release adds a path to `run_worker_first` and the deployment's configuration lacks it
- **THEN** `doctor` names the missing path and `deploy-config` regenerates the file with it
