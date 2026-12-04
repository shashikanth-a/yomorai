import { decodePng, decodePngWindow, encodePng, pngSize, type Raster } from '@yomorai/analysis-visual';
import type { Box } from '@yomorai/schemas';

/**
 * Crop a screenshot to a region (CSS pixels) with some surrounding context,
 * so a vision model looks at the difference and not at a whole page.
 *
 * Only the rows down to the crop's last row are decompressed and only the crop is kept (VISUAL-006): a
 * crop near the top of a 20 000-pixel page reads a tenth of it, in memory bounded by the crop and two rows
 * rather than the whole image. An image the screenshot decoder does not read row by row (interlaced, a
 * palette) is decoded whole; either way the bytes are those of cropping the whole decoded image.
 */
export async function cropPng(png: Uint8Array, region: Box, scale: number, opts: { padding?: number; maxSide?: number; fill?: Box[] } = {}): Promise<Uint8Array> {
  const size = pngSize(png);
  const crop = size ? cropBox(size, region, scale, opts) : null;
  if (crop) {
    const window = await decodePngWindow(png, crop);
    if (window) {
      // MODEL-008: sensitive regions are filled with an opaque colour in the image itself.
      for (const b of opts.fill ?? []) fillBox(window, b, scale, crop.x, crop.y);
      return encodePng(window);
    }
  }
  const src = decodePng(png);
  for (const b of opts.fill ?? []) fillBox(src, b, scale, 0, 0);
  const c = cropBox(src, region, scale, opts);
  // Never the original bytes: the filled image is returned even when no crop applies.
  if (!c) return encodePng(src);
  const out: Raster = { width: c.width, height: c.height, data: new Uint8Array(c.width * c.height * 4) };
  for (let row = 0; row < c.height; row++) out.data.set(src.data.subarray(((c.y + row) * src.width + c.x) * 4, ((c.y + row) * src.width + c.x + c.width) * 4), row * c.width * 4);
  return encodePng(out);
}

/** The crop in image pixels, or null when the region leaves nothing of the image. */
function cropBox(image: { width: number; height: number }, region: Box, scale: number, opts: { padding?: number; maxSide?: number }): { x: number; y: number; width: number; height: number } | null {
  const pad = (opts.padding ?? 120) * scale;
  const maxSide = (opts.maxSide ?? 900) * scale;
  let x = Math.max(0, Math.floor(region.x * scale - pad));
  let y = Math.max(0, Math.floor(region.y * scale - pad));
  let w = Math.min(image.width - x, Math.ceil(region.width * scale + pad * 2));
  let h = Math.min(image.height - y, Math.ceil(region.height * scale + pad * 2));
  if (w > maxSide) {
    x += Math.floor((w - maxSide) / 2);
    w = maxSide;
  }
  if (h > maxSide) {
    y += Math.floor((h - maxSide) / 2);
    h = maxSide;
  }
  return w <= 0 || h <= 0 ? null : { x, y, width: w, height: h };
}

/**
 * Fill a CSS-pixel box with opaque black, clipped to the image. `img` is the part of the image whose top-left
 * pixel is (`ox`, `oy`) of the whole; a box filled before or after cropping gives the same pixels.
 */
function fillBox(img: Raster, box: Box, scale: number, ox: number, oy: number): void {
  const x0 = Math.max(0, Math.floor(box.x * scale) - ox);
  const y0 = Math.max(0, Math.floor(box.y * scale) - oy);
  const x1 = Math.min(img.width, Math.ceil((box.x + box.width) * scale) - ox);
  const y1 = Math.min(img.height, Math.ceil((box.y + box.height) * scale) - oy);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * img.width + x) * 4;
      img.data[i] = 0;
      img.data[i + 1] = 0;
      img.data[i + 2] = 0;
      img.data[i + 3] = 255;
    }
  }
}
