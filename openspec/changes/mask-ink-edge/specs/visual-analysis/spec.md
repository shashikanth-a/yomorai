# Spec Delta

## ADDED Requirements

### Requirement: A mask covers its element's painted edge
ID VISUAL-010. A mask (VISUAL-002) SHALL leave out of the comparison its element's box rounded outward to whole device pixels and one device pixel beyond it on every side, so that anti-aliased ink painted just past the layout box is not compared. The masked-region report SHALL keep the element's own box. The padding SHALL be exactly one device pixel; a change confined to it is not compared.

#### Scenario: A clock digit painted past its box
- **WHEN** a masked clock's box ends on a whole pixel, its last digit paints one pixel past that edge in preview and not in production, and the page also changed elsewhere
- **THEN** no pixel difference is reported at the clock's edge

#### Scenario: A real change just past the padding
- **WHEN** a one-pixel change lies two device pixels past a masked element's edge, and the page also changed elsewhere
- **THEN** that pixel is reported as a changed region

#### Scenario: A real change exactly adjacent to the mask
- **WHEN** a one-pixel change lies in the device pixel immediately next to a masked element's edge
- **THEN** it is not compared, as the element's own anti-aliased ink would not be: the accepted cost of the padding
