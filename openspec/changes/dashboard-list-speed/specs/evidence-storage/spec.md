# Spec Delta

## ADDED Requirements

### Requirement: Report summaries stored with the report
ID STORE-007. When a review report is stored, its summary SHALL be stored by the same statement. The summary holds the conclusion, finding counts by classification, evidence completeness and cost, and comes from the one function that derives it. The summaries of a page of reviews SHALL be readable in one query. A report whose stored summary is missing or was made from another generation of the report SHALL be summarized from the report itself, and that summary SHALL be stored for later reads.

#### Scenario: Report saved
- **WHEN** a report is saved
- **THEN** its summary is readable without reading the report and equals the summary derived from the report

#### Scenario: Report stored before summaries
- **WHEN** a list reads a report stored by a release that kept no summary
- **THEN** the summary derived from the report is returned and stored, and the next read does not read the report
