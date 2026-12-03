# Tasks

## 1. Mask edge (VISUAL-010)

- [x] 1.1 `rasteriseMask` grows each box by one device pixel beyond its outward-rounded edge, in Node and in the browser alike (VISUAL-010).
- [x] 1.2 Tests: a clock whose box ends on a whole pixel and whose digit paints one pixel past it gives no pixel difference; the mask is one device pixel larger at scales 1 and 2 and clipped at the canvas (VISUAL-010).
- [x] 1.3 Test the limit: a one-pixel change two device pixels past a masked edge is reported, one exactly adjacent is not (VISUAL-010).
