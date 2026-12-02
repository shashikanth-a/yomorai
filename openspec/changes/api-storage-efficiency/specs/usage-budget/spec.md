# Spec Delta

## ADDED Requirements

### Requirement: Spend totals over the whole ledger
ID BUDGET-010. Spend totals, by category, model, stage, day and month, and the price tables named, SHALL be computed by the database over every ledger entry in scope, however many there are; listing entries SHALL be paged and SHALL NOT bound a total.

#### Scenario: A busy installation
- **WHEN** an installation's ledger holds more than 10,000 entries in the period
- **THEN** its spend view's total equals the sum of every entry's cost
