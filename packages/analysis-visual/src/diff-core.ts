import type { Box } from '@yomorai/schemas';

/**
 * The pixel comparison itself, written to be self-contained: it refers to nothing outside its own body
 * but its arguments, so the very same function runs in Node and, serialised with `toString()`, inside a
 * browser page (VISUAL-006). Both places therefore give the same verdicts by construction; only how the
 * images were decoded differs, and decoding a PNG is exact.
 */

export interface PixelRegion {
  /** Device pixels. */
  box: Box;
  diffPixels: number;
}

export interface PixelDiff {
  width: number;
  height: number;
  diffPixels: number;
  maskedPixels: number;
  /** Differing pixels over unmasked pixels. */
  diffRatio: number;
  /** RGBA: differing pixels are opaque red, everything else transparent. */
  output: Uint8Array;
  regions: PixelRegion[];
  /** Set when the two images had different sizes and were padded to a common canvas. */
  padded: boolean;
}

export interface RasterLike {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}

export type Pixelmatch = (
  img1: Uint8Array | Uint8ClampedArray,
  img2: Uint8Array | Uint8ClampedArray,
  output: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  options: Record<string, unknown>,
) => number;

/**
 * VISUAL-001: compares two rasters on a canvas large enough for both. Pixels that exist in only one image
 * count as different. Anti-aliased pixels are detected and not counted. `ignore` has one byte per canvas
 * pixel. Tiles keep the working memory bounded for very tall screenshots; differing pixels are grouped on
 * a coarse grid (8 CSS pixels) whose cells join a region when 2 cells apart or closer.
 */
export function diffCore(a: RasterLike, b: RasterLike, ignore: Uint8Array | null, options: { threshold: number; scale: number }, pixelmatch: Pixelmatch): PixelDiff {
  const TILE_HEIGHT = 2000;
  const CELL_PX = 8;
  const MERGE_CELLS = 2;
  const width = Math.max(a.width, b.width);
  const height = Math.max(a.height, b.height);
  const commonW = Math.min(a.width, b.width);
  const commonH = Math.min(a.height, b.height);
  const padded = a.width !== b.width || a.height !== b.height;
  const output = new Uint8Array(width * height * 4);
  /** Rows `y0..y0+h` of a raster at canvas width; zero-filled where the raster has no pixels. */
  const tileOf = (r: RasterLike, y0: number, h: number): Uint8Array | Uint8ClampedArray => {
    if (r.width === width && y0 + h <= r.height) return r.data.subarray(y0 * width * 4, (y0 + h) * width * 4);
    const tile = new Uint8Array(width * h * 4);
    const rows = Math.min(h, Math.max(0, r.height - y0));
    for (let row = 0; row < rows; row++) {
      const from = (y0 + row) * r.width * 4;
      tile.set(r.data.subarray(from, from + r.width * 4), row * width * 4);
    }
    return tile;
  };

  const cell = Math.max(1, Math.round(CELL_PX * options.scale));
  const cols = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  const count = new Uint32Array(cols * rows);
  const minX = new Int32Array(cols * rows).fill(width);
  const minY = new Int32Array(cols * rows).fill(height);
  const maxX = new Int32Array(cols * rows).fill(-1);
  const maxY = new Int32Array(cols * rows).fill(-1);

  let diffPixels = 0;
  let maskedPixels = 0;
  if (ignore) for (let i = 0; i < ignore.length; i++) if (ignore[i]) maskedPixels += 1;

  for (let y0 = 0; y0 < height; y0 += TILE_HEIGHT) {
    const h = Math.min(TILE_HEIGHT, height - y0);
    const out = output.subarray(y0 * width * 4, (y0 + h) * width * 4);
    let tileIgnore = ignore ? ignore.subarray(y0 * width, (y0 + h) * width) : undefined;
    if (padded) {
      // Outside the area both images cover there is nothing to compare colour with:
      // keep the comparison away from it and count those pixels as different below.
      const merged = new Uint8Array(width * h);
      if (tileIgnore) merged.set(tileIgnore);
      for (let row = 0; row < h; row++) {
        if (y0 + row >= commonH) merged.fill(1, row * width, (row + 1) * width);
        else if (commonW < width) merged.fill(1, row * width + commonW, (row + 1) * width);
      }
      for (let row = 0; row < h; row++) {
        const y = y0 + row;
        for (let x = y >= commonH ? 0 : commonW; x < width; x++) {
          if (ignore && ignore[y * width + x]) continue;
          const p = (row * width + x) * 4;
          out[p] = 255;
          out[p + 1] = 0;
          out[p + 2] = 0;
          out[p + 3] = 255;
        }
      }
      tileIgnore = merged;
    }
    pixelmatch(tileOf(a, y0, h), tileOf(b, y0, h), out, width, h, {
      threshold: options.threshold,
      includeAA: false,
      diffMask: true,
      diffColor: [255, 0, 0],
      ...(tileIgnore ? { ignoreMask: tileIgnore } : {}),
    });
    for (let row = 0; row < h; row++) {
      const y = y0 + row;
      const cellRow = Math.floor(y / cell) * cols;
      for (let x = 0; x < width; x++) {
        if (out[(row * width + x) * 4 + 3] === 0) continue;
        diffPixels += 1;
        const c = cellRow + Math.floor(x / cell);
        count[c] = (count[c] ?? 0) + 1;
        if (x < (minX[c] ?? 0)) minX[c] = x;
        if (x > (maxX[c] ?? 0)) maxX[c] = x;
        if (y < (minY[c] ?? 0)) minY[c] = y;
        if (y > (maxY[c] ?? 0)) maxY[c] = y;
      }
    }
  }

  // Connected components over the coarse grid.
  const seen = new Uint8Array(cols * rows);
  const regions: PixelRegion[] = [];
  const queue: number[] = [];
  for (let start = 0; start < count.length; start++) {
    if (!count[start] || seen[start]) continue;
    let x0 = width;
    let y0 = height;
    let x1 = -1;
    let y1 = -1;
    let pixels = 0;
    seen[start] = 1;
    queue.push(start);
    while (queue.length > 0) {
      const c = queue.pop() ?? 0;
      pixels += count[c] ?? 0;
      x0 = Math.min(x0, minX[c] ?? x0);
      y0 = Math.min(y0, minY[c] ?? y0);
      x1 = Math.max(x1, maxX[c] ?? x1);
      y1 = Math.max(y1, maxY[c] ?? y1);
      const cx = c % cols;
      const cy = (c - cx) / cols;
      for (let ny = Math.max(0, cy - MERGE_CELLS); ny <= Math.min(rows - 1, cy + MERGE_CELLS); ny++) {
        for (let nx = Math.max(0, cx - MERGE_CELLS); nx <= Math.min(cols - 1, cx + MERGE_CELLS); nx++) {
          const n = ny * cols + nx;
          if (count[n] && !seen[n]) {
            seen[n] = 1;
            queue.push(n);
          }
        }
      }
    }
    regions.push({ box: { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 }, diffPixels: pixels });
  }
  regions.sort((p, q) => p.box.y - q.box.y || p.box.x - q.box.x || p.box.width - q.box.width || p.box.height - q.box.height);

  const unmasked = width * height - maskedPixels;
  return { width, height, diffPixels, maskedPixels, diffRatio: unmasked > 0 ? diffPixels / unmasked : 0, output, regions, padded };
}

/**
 * Rasterises CSS-pixel boxes into a one-byte-per-pixel ignore mask. Self-contained, like `diffCore`.
 * VISUAL-010: each box is rounded outward to whole device pixels and grown by one device pixel on every
 * side, because a masked element's anti-aliased ink can reach one pixel past its layout box (a clock's
 * last digit, when the box ends on a whole pixel).
 */
export function rasteriseMask(width: number, height: number, boxes: { box: Box; scale: number }[]): Uint8Array {
  const EDGE = 1;
  const mask = new Uint8Array(width * height);
  for (const { box, scale } of boxes) {
    const x0 = Math.max(0, Math.floor(box.x * scale) - EDGE);
    const y0 = Math.max(0, Math.floor(box.y * scale) - EDGE);
    const x1 = Math.min(width, Math.ceil((box.x + box.width) * scale) + EDGE);
    const y1 = Math.min(height, Math.ceil((box.y + box.height) * scale) + EDGE);
    for (let y = y0; y < y1; y++) mask.fill(1, y * width + x0, y * width + x1);
  }
  return mask;
}
