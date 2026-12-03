# Proposal: A mask covers the edge its element paints

## Why

The browser end-to-end run on main for "Release 0.0.4" failed CLI-005: the CLI's review had one finding the engine's own review did not, an inconclusive `pixel_change` of one pixel at 1320,1261 on `/products` at desktop-1440, after the failed filters interaction. That pixel is the sample shop's footer clock. The `<time>` element is masked (VISUAL-002), and its layout box ends exactly at x = 1320, so the mask covered columns up to 1319. On Linux Chromium the seconds digit "4" paints its anti-aliased edge into column 1320 and "2" does not. When production showed `…2` and the preview `…4` (or the reverse), that one pixel differed outside the mask. The checkpoint also held a large real difference (the broken modal), so regions were reported, and the second production pass, a second or more later, did not show the same pair of digits, so it was not self-variance. The result was an unexplained one-pixel difference beside a masked clock.

Measured by rendering the clock at 68 fixed times in Linux Chromium (the CI browser): 36 of 2,278 pairs differ outside the layout-box mask, all at that pixel and all for the digits 2 and 4. With the mask one pixel larger, none do. macOS Chromium paints no pixel outside the box, which is why the failure did not reproduce locally.

This is a product defect, not a test one. VISUAL-002's own scenario says a footer clock is masked and excluded from the diff, and a real site with a clock or a timestamp would get the same spurious finding whenever its page also changed.

## What changes

- **Mask edge (VISUAL-010).** A mask is rasterised from its CSS box rounded outward to whole device pixels, then one device pixel further on every side. The reported masked regions keep the element's own box. The rule is in `rasteriseMask`, which runs both in Node and in the browser (VISUAL-006), so both comparators keep giving the same results.
- **Limit.** The padding is exactly one device pixel. A genuine change confined to the single device pixel next to a masked element is not compared, because it cannot be told apart from that element's anti-aliased ink; a change two device pixels out, or anything larger that reaches past the padding, is compared and reported as before. One pixel is what the measurement needed (no differing pixel lay further out), so the loss is kept to that strip.

## Impact

Changed: `packages/analysis-visual`.

Formal models: none. No model covers pixel comparison.

Requirements: adds VISUAL-010, which refines VISUAL-002 (what a mask covers, not when one applies).
