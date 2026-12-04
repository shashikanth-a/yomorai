import { deflateSync, inflateSync } from 'node:zlib';
import { PNG } from 'pngjs';

/** A decoded image: RGBA, 4 bytes per pixel, in its own zero-offset buffer. */
export interface Raster {
  width: number;
  height: number;
  data: Uint8Array;
}

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

/** Width and height from the header, without decoding the image. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 24 || SIGNATURE.some((b, i) => bytes[i] !== b)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/**
 * VISUAL-006: decodes the images browsers produce for screenshots (8-bit RGB or RGBA, not interlaced)
 * with one native inflate and a tight unfilter loop; anything else goes through the general decoder.
 * Both give the same pixels: PNG is lossless and the format leaves no room for interpretation here.
 */
export function decodePng(bytes: Uint8Array): Raster {
  return decodeScreenshotPng(bytes) ?? decodeGeneral(bytes);
}

function decodeGeneral(bytes: Uint8Array): Raster {
  const png = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  // Copied so the pixel data starts at offset 0 of its buffer, which 32-bit views need.
  return { width: png.width, height: png.height, data: new Uint8Array(png.data) };
}

/** A plain 8-bit RGB(A), non-interlaced image's header and compressed data; null for anything else. */
interface ScreenshotLayout {
  width: number;
  height: number;
  channels: 3 | 4;
  idat: Uint8Array[];
}

function screenshotLayout(bytes: Uint8Array): ScreenshotLayout | null {
  const size = pngSize(bytes);
  if (!size) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const idat: Uint8Array[] = [];
  let colorType = -1;
  for (let at = 8; at + 8 <= bytes.byteLength;) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4]!, bytes[at + 5]!, bytes[at + 6]!, bytes[at + 7]!);
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      const bitDepth = body[8],
        interlace = body[12];
      colorType = body[9]!;
      if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) return null;
    } else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    // Transparency or a palette would change how pixels are read: leave those to the general decoder.
    else if (type === 'tRNS' || type === 'PLTE') return null;
    at += 12 + length;
  }
  if (colorType < 0 || idat.length === 0) return null;
  return { ...size, channels: colorType === 6 ? 4 : 3, idat };
}

/**
 * Reconstructs one filtered row in place: `stride` bytes of `cur` from `at`, its filter type `filter`, the
 * reconstructed row above at `up` of `above` (all zeros above the first row, as the format defines). Every
 * filter refers only to bytes already reconstructed. False for an unknown filter type.
 */
function unfilterRow(filter: number, cur: Uint8Array, at: number, above: Uint8Array, up: number, stride: number, channels: number): boolean {
  if (filter === 0) return true;
  const end = at + stride;
  const d = up - at;
  if (filter === 1) {
    for (let i = at + channels; i < end; i++) cur[i] = (cur[i]! + cur[i - channels]!) & 255;
  } else if (filter === 2) {
    for (let i = at; i < end; i++) cur[i] = (cur[i]! + above[i + d]!) & 255;
  } else if (filter === 3) {
    for (let i = at, e = at + channels; i < e; i++) cur[i] = (cur[i]! + (above[i + d]! >> 1)) & 255;
    for (let i = at + channels; i < end; i++) cur[i] = (cur[i]! + ((cur[i - channels]! + above[i + d]!) >> 1)) & 255;
  } else if (filter === 4) {
    for (let i = at, e = at + channels; i < e; i++) cur[i] = (cur[i]! + above[i + d]!) & 255;
    for (let i = at + channels; i < end; i++) {
      const a = cur[i - channels]!,
        b = above[i + d]!,
        c = above[i + d - channels]!;
      let pa = b - c,
        pb = a - c,
        pc = a + b - c - c;
      if (pa < 0) pa = -pa;
      if (pb < 0) pb = -pb;
      if (pc < 0) pc = -pc;
      cur[i] = (cur[i]! + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
    }
  } else return false;
  return true;
}

/** The fast path; null when the image is not a plain 8-bit RGB(A) image. */
export function decodeScreenshotPng(bytes: Uint8Array): Raster | null {
  const layout = screenshotLayout(bytes);
  if (!layout) return null;
  const { width, height, channels, idat } = layout;
  const stride = width * channels;
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(inflateSync(idat.length === 1 ? idat[0]! : concat(idat)));
  } catch {
    return null;
  }
  if (raw.byteLength < height * (stride + 1)) return null;
  // Rows are reconstructed in place, each from the one above it.
  const row = stride + 1;
  const zeros = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const at = y * row + 1;
    if (!(y > 0 ? unfilterRow(raw[at - 1]!, raw, at, raw, at - row, stride, channels) : unfilterRow(raw[0]!, raw, 1, zeros, 0, stride, channels))) return null;
  }
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) toRgba(raw, y * row + 1, width, channels, out, y * width * 4);
  return { width, height, data: out };
}

/** `width` pixels of reconstructed row data from `at` of `raw`, as RGBA at `to` of `out`. */
function toRgba(raw: Uint8Array, at: number, width: number, channels: number, out: Uint8Array, to: number): void {
  if (channels === 4) {
    out.set(raw.subarray(at, at + width * 4), to);
    return;
  }
  for (let s = at, d = to, end = at + width * 3; s < end; s += 3, d += 4) {
    out[d] = raw[s]!;
    out[d + 1] = raw[s + 1]!;
    out[d + 2] = raw[s + 2]!;
    out[d + 3] = 255;
  }
}

/** Compressed bytes handed to the inflater at a time, so that it can be stopped soon after the last row needed. */
const INFLATE_FEED_BYTES = 64 * 1024;

/**
 * The pixels of `window` (image pixels, inside the image) as decodePng would give them, decompressing and
 * reconstructing rows only down to the window's last row and keeping two rows and the window in memory:
 * about `window.width × window.height × 4 + 2 × (width × channels + 1)` bytes plus the inflater's buffers,
 * instead of the whole image twice. Null when the image is not one the fast path reads (interlaced, a
 * palette, transparency, 16-bit, a damaged stream) or the window is not inside it; decode it whole then.
 */
export async function decodePngWindow(bytes: Uint8Array, window: { x: number; y: number; width: number; height: number }): Promise<Raster | null> {
  const layout = screenshotLayout(bytes);
  if (!layout) return null;
  const { width, height, channels, idat } = layout;
  const { x, y, width: w, height: h } = window;
  if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > width || y + h > height) return null;
  const stride = width * channels;
  const row = stride + 1;
  const last = y + h;
  const out = new Uint8Array(w * h * 4);
  let cur = new Uint8Array(row);
  let above = new Uint8Array(row);
  let filled = 0;
  let n = 0;
  // The web-standard decompressor, the same on every host; `deflate` is the zlib format PNG uses.
  const inflater = new DecompressionStream('deflate');
  const writer = inflater.writable.getWriter();
  const reader = inflater.readable.getReader();
  void (async () => {
    for (const part of idat) for (let at = 0; at < part.byteLength; at += INFLATE_FEED_BYTES) await writer.write(part.slice(at, at + INFLATE_FEED_BYTES));
    await writer.close();
  })().catch(() => {});
  try {
    while (n < last) {
      const chunk = await reader.read();
      if (chunk.done) return null;
      const data = chunk.value;
      for (let i = 0; i < data.byteLength && n < last;) {
        const take = Math.min(row - filled, data.byteLength - i);
        cur.set(data.subarray(i, i + take), filled);
        filled += take;
        i += take;
        if (filled < row) break;
        if (!unfilterRow(cur[0]!, cur, 1, above, 1, stride, channels)) return null;
        if (n >= y) toRgba(cur, 1 + x * channels, w, channels, out, (n - y) * w * 4);
        [cur, above] = [above, cur];
        filled = 0;
        n++;
      }
    }
    return { width: w, height: h, data: out };
  } catch {
    return null;
  } finally {
    // Stops the inflater: the rest of the image is never decompressed.
    void reader.cancel().catch(() => {});
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/**
 * Encodes an RGBA raster. Difference masks are mostly transparent, so rows are stored unfiltered at the
 * fastest compression level: the cost is a little size, not time (VISUAL-006).
 */
export function encodePng(raster: Raster): Uint8Array {
  const { width, height, data } = raster;
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const header = new Uint8Array(13);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  header.set([8, 6, 0, 0, 0], 8);
  return concat([new Uint8Array(SIGNATURE), chunk('IHDR', header), chunk('IDAT', new Uint8Array(deflateSync(raw, { level: 1 }))), chunk('IEND', new Uint8Array(0))]);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.byteLength);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + body.byteLength; i++) crc = CRC_TABLE[(crc ^ out[i]!) & 255]! ^ (crc >>> 8);
  view.setUint32(8 + body.byteLength, (crc ^ 0xffffffff) >>> 0);
  return out;
}
