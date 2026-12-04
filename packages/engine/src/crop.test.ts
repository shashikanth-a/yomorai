import { deflateSync, crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import { decodePng, decodePngWindow, encodePng } from '@yomorai/analysis-visual';
import { cropPng } from './crop.ts';

const image = (width: number, height: number) => {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set([i % 251, (i * 7) % 253, 200, 255], i * 4);
  return { width, height, data };
};

describe('cropPng', () => {
  it('[MODEL-008] crops around the region with padding, filling sensitive boxes before cropping', async () => {
    const src = image(400, 300);
    const out = decodePng(await cropPng(encodePng(src), { x: 100, y: 100, width: 50, height: 40 }, 1, { padding: 20, fill: [{ x: 110, y: 110, width: 10, height: 10 }] }));
    expect([out.width, out.height]).toEqual([90, 80]);
    // The pixel at (0, 0) of the crop is (80, 80) of the source.
    expect([...out.data.subarray(0, 4)]).toEqual([...src.data.subarray((80 * 400 + 80) * 4, (80 * 400 + 80) * 4 + 4)]);
    // (110, 110) is filled: at (30, 30) in the crop.
    expect([...out.data.subarray((30 * 90 + 30) * 4, (30 * 90 + 30) * 4 + 4)]).toEqual([0, 0, 0, 255]);
  });

  it('[MODEL-008] never returns the original bytes, even when no crop applies', async () => {
    const png = encodePng(image(10, 10));
    const out = await cropPng(png, { x: 50, y: 50, width: 5, height: 5 }, 1, { padding: 0, fill: [{ x: 0, y: 0, width: 2, height: 2 }] });
    expect(out).not.toBe(png);
    expect([...decodePng(out).data.subarray(0, 4)]).toEqual([0, 0, 0, 255]);
  });
});

/** The crop as it was made before rows were decoded on demand: the whole image decoded, filled, then cut. */
function referenceCrop(png: Uint8Array, region: { x: number; y: number; width: number; height: number }, scale: number, fill: { x: number; y: number; width: number; height: number }[] = []) {
  const src = decodePng(png);
  for (const b of fill) {
    for (let y = Math.max(0, Math.floor(b.y * scale)); y < Math.min(src.height, Math.ceil((b.y + b.height) * scale)); y++)
      for (let x = Math.max(0, Math.floor(b.x * scale)); x < Math.min(src.width, Math.ceil((b.x + b.width) * scale)); x++) src.data.set([0, 0, 0, 255], (y * src.width + x) * 4);
  }
  const pad = 120 * scale;
  const max = 900 * scale;
  let x = Math.max(0, Math.floor(region.x * scale - pad));
  let y = Math.max(0, Math.floor(region.y * scale - pad));
  let w = Math.min(src.width - x, Math.ceil(region.width * scale + pad * 2));
  let h = Math.min(src.height - y, Math.ceil(region.height * scale + pad * 2));
  if (w > max) [x, w] = [x + Math.floor((w - max) / 2), max];
  if (h > max) [y, h] = [y + Math.floor((h - max) / 2), max];
  const out = new Uint8Array(w * h * 4);
  for (let r = 0; r < h; r++) out.set(src.data.subarray(((y + r) * src.width + x) * 4, ((y + r) * src.width + x + w) * 4), r * w * 4);
  return encodePng({ width: w, height: h, data: out });
}

/** A synthetic page: bands, gradients and noise, so the encoder picks every filter type somewhere. */
function page(width: number, height: number, colorType: 2 | 6): Uint8Array {
  const png = new PNG({ width, height });
  let seed = 7;
  for (let y = 0; y < height; y++) {
    const band = Math.floor(y / 37) % 5;
    for (let x = 0; x < width; x++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const i = (y * width + x) * 4;
      const v =
        band === 0
          ? [240, 240, 240]
          : band === 1
            ? [x & 255, y & 255, (x + y) & 255]
            : band === 2
              ? [seed & 255, (seed >> 8) & 255, (seed >> 16) & 255]
              : band === 3
                ? [20, 120, 220]
                : [(x * 3) & 255, 90, (y * 5) & 255];
      png.data[i] = v[0]!;
      png.data[i + 1] = v[1]!;
      png.data[i + 2] = v[2]!;
      png.data[i + 3] = colorType === 6 ? (x + y) & 255 : 255;
    }
  }
  return new Uint8Array(PNG.sync.write(png, { colorType, inputColorType: 6, filterType: -1 }));
}

/** A small Adam7-interlaced RGB image, which the row-by-row decoder does not read. */
function interlaced(width: number, height: number): Uint8Array {
  const passes = [
    [0, 0, 8, 8],
    [4, 0, 8, 8],
    [0, 4, 4, 8],
    [2, 0, 4, 4],
    [0, 2, 2, 4],
    [1, 0, 2, 2],
    [0, 1, 1, 2],
  ];
  const raw: number[] = [];
  for (const [x0, y0, dx, dy] of passes) {
    for (let y = y0!; y < height; y += dy!) {
      if (x0! >= width) continue;
      raw.push(0);
      for (let x = x0!; x < width; x += dx!) raw.push((x * 9) & 255, (y * 13) & 255, (x * y) & 255);
    }
  }
  const chunk = (type: string, body: Uint8Array) => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, 'latin1');
    out.set(body, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 1], 8);
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.from(raw))), chunk('IEND', Buffer.alloc(0))]));
}

describe('cropPng decodes only the rows it needs', () => {
  it('[VISUAL-006, MODEL-008] crops of real-size tall pages are byte-identical to cropping the whole decoded image', async () => {
    const cases: [Uint8Array, number, { x: number; y: number; width: number; height: number }, { x: number; y: number; width: number; height: number }[]][] = [];
    const wide = page(1440, 10_000, 2);
    const tall = page(780, 20_000, 6);
    expect(decodePngWindow).toBeTypeOf('function');
    cases.push([wide, 1, { x: 72, y: 797.31, width: 920, height: 21.69 }, []]);
    cases.push([wide, 1, { x: 100, y: 9_850, width: 300, height: 400 }, [{ x: 120, y: 9_900, width: 50, height: 30 }]]);
    cases.push([wide, 1, { x: 1_400, y: 0, width: 300, height: 5_000 }, [{ x: 0, y: 0, width: 2_000, height: 3 }]]);
    cases.push([tall, 2, { x: 20, y: 746.36, width: 350, height: 21.69 }, [{ x: 30, y: 760, width: 100, height: 10 }]]);
    cases.push([tall, 2, { x: 10, y: 400, width: 700, height: 2_000 }, []]);
    for (const [png, scale, region, fill] of cases)
      expect(Buffer.from(await cropPng(png, region, scale, { fill })).equals(Buffer.from(referenceCrop(png, region, scale, fill))), JSON.stringify(region)).toBe(true);
  }, 60_000);

  it('[VISUAL-006] stops decompressing after the last row it needs', async () => {
    const png = page(400, 3_000, 2);
    // Everything after the first 200 rows is damaged: a crop near the top never reaches it.
    const window = await decodePngWindow(damagedAfter(png, 0.2), { x: 10, y: 20, width: 100, height: 50 });
    expect(window).not.toBeNull();
    const whole = decodePng(png);
    for (let r = 0; r < 50; r++) expect([...window!.data.subarray(r * 400, r * 400 + 400)]).toEqual([...whole.data.subarray(((20 + r) * 400 + 10) * 4, ((20 + r) * 400 + 110) * 4)]);
  });

  it('[VISUAL-006] an interlaced, grey or unreadable image is decoded whole, with the same crop', async () => {
    const region = { x: 2, y: 3, width: 6, height: 5 };
    const adam7 = interlaced(17, 13);
    expect(await decodePngWindow(adam7, { x: 0, y: 0, width: 4, height: 4 })).toBeNull();
    expect(Buffer.from(await cropPng(adam7, region, 1, { padding: 1, maxSide: 900, fill: [{ x: 3, y: 4, width: 1, height: 1 }] }))).toEqual(
      Buffer.from(await cropPng(encodePng(decodePng(adam7)), region, 1, { padding: 1, maxSide: 900, fill: [{ x: 3, y: 4, width: 1, height: 1 }] })),
    );
    const grey = new PNG({ width: 30, height: 30 });
    grey.data.fill(128);
    const greyPng = new Uint8Array(PNG.sync.write(grey, { colorType: 0, inputColorType: 6 }));
    expect(await decodePngWindow(greyPng, { x: 0, y: 0, width: 4, height: 4 })).toBeNull();
    expect(decodePng(await cropPng(greyPng, region, 1)).width).toBe(30);
  });
});

/** The PNG with its compressed data overwritten from `fraction` of the way in. */
function damagedAfter(png: Uint8Array, fraction: number): Uint8Array {
  const out = new Uint8Array(png);
  const view = new DataView(out.buffer);
  for (let at = 8; at + 8 <= out.byteLength;) {
    const length = view.getUint32(at);
    if (String.fromCharCode(...out.subarray(at + 4, at + 8)) === 'IDAT') {
      out.fill(0xff, at + 8 + Math.floor(length * fraction), at + 8 + length);
      break;
    }
    at += 12 + length;
  }
  return out;
}
