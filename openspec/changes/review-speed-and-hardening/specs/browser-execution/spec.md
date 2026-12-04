# Spec Delta

## ADDED Requirements

### Requirement: Bounded execution pool
ID BROWSER-009. Browser executions of one review SHALL run in a bounded pool (configurable; default 4 locally, 2 on hosted CI runners), production and preview concurrently, while a scenario's production runs SHALL start only after its own preview run (SCEN-008) and derived scenarios only after their source visit (SCEN-007). Each execution SHALL still use a fresh isolated context (BROWSER-006), and duration and budget limits SHALL count every in-flight execution.

#### Scenario: Pool of four
- **WHEN** a review has 12 scenarios and the pool size is 4
- **THEN** at most 4 executions are in flight at any time, and each runs in its own context that is closed when it ends

#### Scenario: Production waits for its preview
- **WHEN** the preview run of scenario A has not finished
- **THEN** no production run of scenario A has started, while preview runs of other scenarios proceed

#### Scenario: Duration limit with executions in flight
- **WHEN** the review reaches its duration limit while 3 executions are running
- **THEN** those executions are stopped, their contexts destroyed, and the review is reported as partial

### Requirement: Event-driven readiness
ID BROWSER-010. Readiness after navigation and each step SHALL come from observable signals (an application signal or selector, else network idle, then loaded web fonts and a layout holding across frames, bounded; endless or cycling motion ends that wait), not fixed polling, once per page, with a quiet window (default 150 ms) only when no signal is observable. A page a step led to SHALL be awaited like a navigation, but not a history change keeping path and query. The signal used is recorded.

#### Scenario: Application signals readiness
- **WHEN** the configured readiness signal becomes true 80 ms after load
- **THEN** the checkpoint is captured without waiting for a quiet window, and the metadata records `readiness: app_signal`

#### Scenario: A link that leaves through a transition
- **WHEN** a clicked link opens the next page after a scripted exit transition, and that page finishes a scripted entrance and adds content before raising its readiness flag
- **THEN** the checkpoint is captured on the next page after its readiness flag, with its entrance finished

#### Scenario: A spinner that never stops
- **WHEN** a page keeps rotating a spinner by script after it is otherwise ready
- **THEN** the layout wait ends once the motion is seen to cycle, before its bound

#### Scenario: Chatty page
- **WHEN** a page never becomes network-idle
- **THEN** capture proceeds after the configured maximum wait and the metadata records `readiness: timeout`

### Requirement: Browser session resilience
ID BROWSER-011. A failed, closed or disconnected browser SHALL NOT be reused or cached; the next execution SHALL reconnect or launch anew. Launch-rate and concurrency rejections (HTTP 429, honouring `Retry-After`) and transient launch failures SHALL be retried with bounded jittered backoff and reported as retryable. Warm sessions MAY be kept and reconnected, but every execution SHALL create and destroy its own context (BROWSER-006).

#### Scenario: Browser released mid-review
- **WHEN** the remote browser session closes between two executions
- **THEN** the next execution reconnects or launches a new browser instead of failing every later execution

#### Scenario: Launch rate exceeded
- **WHEN** the browser service answers a launch with 429 and `Retry-After: 2`
- **THEN** the launch is retried no sooner than 2 seconds later, at most the configured number of times, and then fails as `browser_unavailable` with `retryable: true`

### Requirement: Per-repository browser limit
ID BROWSER-012. On the Cloudflare deployment, concurrent remote browsers SHALL be limited per repository by the repository's own coordinating object (no global singleton), with a configurable limit that never exceeds the account's documented concurrency; executions SHALL fan out across several browsers up to that limit, each browser holding several contexts. A review that cannot obtain a browser SHALL wait in order, not fail, until its duration limit.

#### Scenario: Two reviews of one repository
- **WHEN** the repository limit is 3 browsers and two reviews each want 2
- **THEN** at most 3 browsers are open for that repository and the remaining executions wait for a slot

### Requirement: Lighter second production pass
ID BROWSER-013. The second production pass used for self-variance (CLASS-010) SHALL capture only what self-variance detection compares (screenshot and DOM snapshot per checkpoint) and SHALL NOT repeat accessibility, focus-order or resource-timing collection; the accessibility engine SHALL be injected once per page rather than per checkpoint.

#### Scenario: Pass two evidence
- **WHEN** production pass 2 of a scenario completes
- **THEN** its evidence contains screenshots and DOM snapshots and no accessibility or timing evidence, and self-variance is still computed

### Requirement: Mobile capture density
ID BROWSER-014. The built-in `mobile-390` profile SHALL be captured at device pixel ratio 2, and the ratio SHALL stay configurable per viewport profile, built-in ones included. Comparison SHALL convert between CSS and image pixels with the capturing profile's ratio, so masks, regions, crops and pixel thresholds (VISUAL-001) mean the same at any ratio; the baseline cache key (STORE-006) SHALL include the ratio.

#### Scenario: Default mobile capture
- **WHEN** a scenario runs with the built-in `mobile-390` profile
- **THEN** both environments capture 390x844 CSS pixels at DPR 2, and the screenshots are 780 image pixels wide

#### Scenario: Operator keeps DPR 3
- **WHEN** the configuration defines `viewports.mobile-390` with `deviceScaleFactor: 3`
- **THEN** that profile is used for both environments, its ratio is recorded in the cache key, and regions and crops are scaled by 3

### Requirement: Streamed checkpoint evidence
ID BROWSER-015. Each checkpoint's screenshot and DOM snapshot SHALL be written to the evidence store as soon as captured, with the usual provenance, hashing and redaction (BROWSER-005, STORE-002, AUTH-004), and then released from the execution's memory. Comparison SHALL read them back from the store, verified by hash, or from buffers bounded per process. Evidence streamed by an execution that later fails SHALL still be metered as storage.

#### Scenario: Scenario with three checkpoints
- **WHEN** an execution captures checkpoints `filled`, `submitted` and `final`
- **THEN** each checkpoint's screenshot and DOM snapshot are stored before the next step runs, and the execution result carries their evidence ids, not their bytes

#### Scenario: Execution fails after the first checkpoint
- **WHEN** an execution stores the first checkpoint and then fails
- **THEN** the stored items keep their provenance and retention, and their bytes are recorded in the spend ledger as storage

### Requirement: Wide fan-out within the launch rate
ID BROWSER-016. On Cloudflare, scenario batches SHALL fan out up to the repository's browser limit (configurable, within the account's documented concurrency), down to one scenario per batch, so a wave takes about as long as its slowest scenario. New browsers of a repository SHALL be launched at least a configurable interval apart (default 400 ms, under 3 launches per second), warm sessions reused, and every execution SHALL keep its own context.

#### Scenario: Twelve derived scenarios, limit twelve
- **WHEN** a wave has 12 scenarios and the repository may hold 12 browsers
- **THEN** 12 batch steps of one scenario each run at once, and their new browsers are launched 400 ms apart

#### Scenario: Launch rate
- **WHEN** 12 batches of one repository ask to launch a browser at the same moment
- **THEN** the launches are spaced at least the interval apart, in the order asked, and a 429 answer is still retried after its `Retry-After`

