# Spec Delta

## ADDED Requirements

### Requirement: Spacing that moved nothing
ID VISUAL-009. Equal left and right margin differences on an element whose box is the same in both environments (auto-centring read differently) SHALL be reported only when pixels changed on the element. A vertical margin, padding, colour, typography or radius difference SHALL not be held to this.

#### Scenario: A centred sticky block
- **WHEN** a block's left and right margins read 0 px in production and 60 px in preview, its box is the same, and no pixel changed
- **THEN** no spacing difference is reported
