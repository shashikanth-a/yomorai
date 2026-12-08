import { describe, expect, it } from 'vitest';
import { judge, LIMIT_MS, readReference } from './latency.ts';

const release = (totalMs: number) => ({ totalMs, commit: '5b44795324d290c62dfbd4d980325f62464c66a4' });

describe('latency benchmark thresholds', () => {
  it('[VERIFY-009, VERIFY-016] the nightly run fails above 60 seconds, or more than 20% above the reference run on the same runner', () => {
    expect(judge({ totalMs: 35_000 }).ok).toBe(true);
    expect(judge({ totalMs: LIMIT_MS + 1 })).toMatchObject({ ok: false });
    expect(judge({ totalMs: LIMIT_MS + 1 }, release(LIMIT_MS))).toMatchObject({ ok: false, reason: expect.stringContaining(String(LIMIT_MS)) });
    expect(judge({ totalMs: 40_000 }, release(34_000))).toMatchObject({ ok: true, reason: expect.stringContaining('5b44795 on this runner') });
    expect(judge({ totalMs: 41_000 }, release(34_000))).toMatchObject({ ok: false, reason: expect.stringContaining('20%') });
  });

  it('[VERIFY-016] a slower runner moves the reference with it: the same code passes on a fast night and a slow one', () => {
    // Measured on hosted runners: the same commit took 38.9 s one night and 50-54 s on others.
    expect(judge({ totalMs: 39_000 }, release(38_900)).ok).toBe(true);
    expect(judge({ totalMs: 52_000 }, release(50_100)).ok).toBe(true);
  });

  it('[VERIFY-016] a reference that was asked for and not measured fails the run instead of passing it', () => {
    for (const text of [null, '', '{', '{}', '{"totalMs":0,"commit":"x"}', '{"totalMs":"40000","commit":"x"}', '{"totalMs":40000}']) {
      expect(readReference(text)).toBeNull();
      expect(judge({ totalMs: 30_000 }, readReference(text))).toMatchObject({ ok: false, reason: expect.stringContaining('not measured') });
    }
    expect(readReference(JSON.stringify({ ...release(40_000), runs: 3 }))).toEqual(release(40_000));
  });
});
