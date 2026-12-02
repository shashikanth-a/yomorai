# Spec Delta

## ADDED Requirements

### Requirement: Lists load with bounded reads
ID DASH-011. Listing a page of reviews SHALL take as many store reads as listing one, and SHALL ask GitHub at most once per pull request whose title is not stored. `/api/repos` and `/api/me` SHALL read repositories at most six at a time. Every API response SHALL carry a `Server-Timing` header counting its store and GitHub calls, naming no repository, user or value. Lists SHALL show the values of the reports they summarize.

#### Scenario: Twenty-five reviews with stored titles
- **WHEN** a page of 25 reviews whose titles are stored is listed
- **THEN** the store is read as many times as for a page of one review (three times on the Worker: the schema check, the reviews and their summaries), GitHub is not called, and `Server-Timing` says so

#### Scenario: Many repositories
- **WHEN** a person who can read twelve repositories opens the overview
- **THEN** their permissions and summaries are read six at a time, never all at once and never one by one
