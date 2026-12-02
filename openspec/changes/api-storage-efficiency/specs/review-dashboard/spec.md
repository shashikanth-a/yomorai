# Spec Delta

## ADDED Requirements

### Requirement: Bounded work per API request
ID DASH-012. API work SHALL be bounded by the page answered, not the stored data: a user's repositories' installations SHALL be read and recorded in one query and one transaction per chunk; usage SHALL read its reviews' pull-request numbers in one query per chunk; the review list SHALL filter by state before the page is cut; the schema version SHALL not be read again once found current; a token's last use SHALL be written at most hourly.

#### Scenario: Filtered review list
- **WHEN** a repository has 30 reviews and the newest 25 are finished, and the list is asked for 25 reviews `pending_approval`
- **THEN** the page holds the pending reviews among the older five, not an empty page

#### Scenario: A token in steady use
- **WHEN** an API token makes one request a minute for an hour
- **THEN** its last use is written once, and again only after the hour has passed
