import { describe, expect, it } from 'vitest';
import { shardFiles } from './test.ts';

describe('splitting test files across CI jobs', () => {
  const files = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts', 'new.test.ts'];
  const durations = { 'a.test.ts': 100, 'b.test.ts': 60, 'c.test.ts': 50, 'd.test.ts': 30, 'e.test.ts': 10 };

  it('[VERIFY-014] every file runs in exactly one shard', () => {
    for (const n of [1, 2, 3, 7]) {
      const all = Array.from({ length: n }, (_, i) => shardFiles(files, i + 1, n, durations)).flat();
      expect(all.sort(), `${n} shards`).toEqual([...files].sort());
    }
  });

  it('[VERIFY-014] shards are balanced by recorded duration; a file without one counts as the median', () => {
    const one = shardFiles(files, 1, 2, durations);
    const two = shardFiles(files, 2, 2, durations);
    const total = (f: string[]) => f.reduce((s, x) => s + ((durations as Record<string, number>)[x] ?? 50), 0);
    expect(Math.abs(total(one) - total(two))).toBeLessThanOrEqual(30);
  });

  it('[VERIFY-014] the split is the same on every machine', () => {
    expect(shardFiles([...files].reverse(), 2, 3, durations)).toEqual(shardFiles(files, 2, 3, durations));
  });
});
