# Proposal: Measure latency against the last release on the same runner

## Why

The nightly latency benchmark (VERIFY-009) compared each night's total with the last green night's. It failed every night from 2026-12-05 against a baseline of 38.9 s, with totals of 50–54 s, and the cause looked like the 0.0.6 changes. It was not:

- Run once each on one 10-core machine, 0.0.5 took 28.9 s and 0.0.6 took 29.7 s.
- On the same hosted runner in one job (4 vCPU, three runs each), 0.0.5 took 46.0 s and 0.0.6 took 45.6 s.
- Every night ran on the same runner image (ubuntu-26.04 20261129.15.1); the hosted runners themselves vary by more than 20%.

A result from another night measures the runner as much as the code. The baseline was also saved only on success, so one fast night set a bar no later night could clear, and the gate could not recover.

## What changes

1. **A same-runner reference (VERIFY-016, new; VERIFY-009 refers to it).** The nightly job checks out the last release tag beside the commit under test, runs the same benchmark there first, and judges the commit against that measurement: a total more than 20% above it fails, as does a total over 60 s. The cross-night baseline cache is removed.
2. **No reference, no pass.** A reference that was asked for and is missing or unreadable fails the run with that reason (no invented evidence): an unmeasured comparison is a gap, not a pass. The release's own verdict does not decide the run; only its measurement is used.
3. **Both results are kept.** The job uploads the commit's and the reference's results together.

The 20% and 60 s thresholds are unchanged. The job takes about 3 minutes longer.
