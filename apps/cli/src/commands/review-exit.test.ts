import { describe, expect, it } from 'vitest';
import type { ReviewReport, Scenario } from '@yomorai/schemas';
import { exitCodeFor } from '@yomorai/reporting';
import { exitFromReport, reviewExitCode } from './review.ts';

const report = (conclusion: ReviewReport['conclusion'], statuses: Scenario['status'][], partial = false) =>
  ({ conclusion, partial, scenarios: statuses.map((status, i) => ({ id: 'sc-' + i, status })) }) as unknown as ReviewReport;

// Every case: the report, whether findings block, and the exit code CLI-004/CLI-007 require.
const CASES: [string, ReviewReport, boolean, number][] = [
  ['blocking findings', report('failure', ['compared']), true, 1],
  ['nothing compared', report('neutral', ['preview_only', 'preview_only'], true), false, 3],
  // A new route answers 404 in production by design: the review is partial, but what it compared stands.
  ['partial, something compared', report('success', ['compared', 'preview_only'], true), false, 0],
  ['application files changed, no scenario planned', report('neutral', [], true), false, 3],
  ['nothing to compare, nothing missing', report('success', []), false, 0],
  ['planned scenarios, none compared, not marked partial', report('neutral', ['preview_only']), false, 3],
  ['clean', report('success', ['compared']), false, 0],
];

describe('review exit code', () => {
  it('[CLI-004, CLI-007] a review that did not finish exits 3; a finished one without a report exits by its findings', async () => {
    expect(await reviewExitCode(false, null, false)).toBe(3);
    expect(await reviewExitCode(true, null, false)).toBe(0);
    expect(await reviewExitCode(true, null, true)).toBe(1);
  });

  it('[CLI-004, CLI-007] the report states the code the rule requires, and the process exits with it', async () => {
    for (const [name, r, blocking, code] of CASES) {
      expect(exitCodeFor(r).code, name).toBe(code);
      expect(await reviewExitCode(true, r, blocking), name).toBe(code);
    }
  });

  it('[CLI-004, CLI-007] without the reporting package the CLI applies the same rule', () => {
    for (const [name, r, blocking, code] of CASES) expect(exitFromReport(true, r, blocking, null), name).toBe(code);
  });
});
