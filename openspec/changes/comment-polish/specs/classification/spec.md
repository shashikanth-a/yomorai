# Spec Delta

## ADDED Requirements

### Requirement: A difference is on the page shown
ID CLASS-022. A difference captured after a scenario clicked, pressed, submitted or navigated SHALL be recorded on the page the preview then showed (the deployment's base path removed), not the page the scenario started on, and decided against the intent for that page. A plain visit SHALL stay on its route even when the server answers with another page. The same difference seen on the same page and viewport by several scenarios SHALL be reported once.

#### Scenario: Back to the home page
- **WHEN** a scenario starts on `/terms`, follows "Back to home", and sees a note the pull request intends on `/`
- **THEN** the difference is recorded on `/`, decided against the intent for `/`, and reported once with the home page's own visit

#### Scenario: A redirected visit
- **WHEN** a visit of `/` is answered with `/en`
- **THEN** its differences stay on `/`
