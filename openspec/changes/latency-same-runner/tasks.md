# Tasks

## 1. Benchmark (VERIFY-016)

- [x] 1.1 `latency.ts`: `--reference <file>` replaces `--baseline`; `judge` fails a total over 60 s, a total more than 20% above the reference, or a reference that was asked for and not measured; `readReference` accepts only a measurement (VERIFY-016).
- [x] 1.2 Tests: thresholds against a same-runner reference, a slower runner moving the reference with it, and a missing or malformed reference failing the run (VERIFY-016).

## 2. Nightly job (VERIFY-016)

- [x] 2.1 Check out the last release tag in a worktree, install it and benchmark it before the commit under test; remove the cross-night baseline cache; upload both results (VERIFY-016).
- [x] 2.2 VERIFY-016 added for the same-runner comparison; VERIFY-009 refers to it in place of the last baseline (VERIFY-009, VERIFY-016).
