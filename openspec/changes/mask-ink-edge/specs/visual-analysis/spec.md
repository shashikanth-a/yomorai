# Spec Delta

## ADDED Requirements

### Requirement: A mask covers its element's painted edge
ID VISUAL-010. A mask (VISUAL-002) SHALL leave out of the comparison its element's box rounded outward to whole device pixels and one device pixel beyond it on every side, so that anti-aliased ink painted just past the layout box is not compared. The masked-region report SHALL keep the element's own box.

#### Scenario: A clock digit painted past its box
- **WHEN** a masked clock's box ends on a whole pixel, its last digit paints one pixel past that edge in preview and not in production, and the page also changed elsewhere
- **THEN** no pixel difference is reported at the clock's edge
