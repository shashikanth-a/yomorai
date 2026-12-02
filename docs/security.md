# Security model

For operators: what Yomorai protects, how, and where the protection ends. The
full threat model, with 26 threats mapped to requirements, assumptions and
residual risks, is [security/threat-model.md](security/threat-model.md).
Reporting a vulnerability: [SECURITY.md](../SECURITY.md).

The central risk is simple: a pull request — possibly from a stranger —
controls the code of the preview deployment and the text of the pull request,
and a review runs a browser with your test credentials next to it and spends
your money. Everything below exists to keep that contained.

## Approval bound to the exact commit

- **No review runs without an approval** of its exact commit. The one
  exception is opt-in: with `trust.autoApproveAuthors` set to `write`,
  `maintain` or `admin`, a pull request whose head branch is in the same
  repository (never a fork) is approved by policy when both its author's
  permission and the permission of whoever opened the pull request or pushed
  that commit (the event's sender), each read live from GitHub for that head
  commit, meet the setting. A collaborator below the setting who pushes to a
  maintainer's branch therefore waits for a maintainer. The sender is the
  pusher only for a push: on opened, reopened and ready for review it is
  whoever clicked, and the commit may have been pushed earlier by someone else
  (a collaborator's commits on a draft a maintainer marks ready). Anyone who can
  push to a branch of the repository holds `write`, so with `write` every one
  of these events may be approved by policy; with `maintain` or `admin` only a
  push is, and the others wait for a maintainer. Pushes by bots such as
  Dependabot do not meet the setting and wait. The approval names
  the author, the sender, the permissions read and the SHA, is audited like
  any other, and never covers another commit; an unreadable permission means
  the review waits for a maintainer.
- An approval names the commit: `/yomorai approve <sha>` with at least 7 hex
  characters, matched against the pull request's **current** head only, and
  stored as the full 40-character SHA. Other channels: the check run's
  approval button, the approval checkbox in Yomorai's pull-request comment,
  the dashboard, `yomorai approve`, the API.
- **Asking for a review is an approval channel (AUTHZ-010).** A request for a
  review of the head (`/yomorai review`, the check's **Run review** and
  **Run again** buttons, GitHub's **Re-run** of the check run or of all checks,
  **Re-run** in the dashboard) approves that exact head when the requester
  passes the same validation as `/yomorai approve`: live permission at the
  approver minimum, self-approval only with `trust.allowSelfApproval`, forks
  only with `trust.forks.allow`. The approval records the channel and is
  audited. A request from GitHub by anyone else is refused, answered once
  per person and commit, and creates nothing, so a collaborator cannot make a
  re-run start, or leave reviews waiting, by pressing a button. In the
  dashboard their request creates a review that waits for a maintainer. A
  button is bound to the commit and the pull request of its check; on an older
  commit it starts nothing. A redelivered event is handled once (LIFE-004),
  and the same refusal of the same person for the same commit is written once.
  An API token approves by asking only with the `approve` scope; a token with
  `review` alone requests a review that waits, whatever the approver minimum.
- The comment's checkbox (GH-006) is the same command, given by the person
  who ticks it. Anyone who can edit the comment can tick it, but it approves
  only if that person's permission, read live from GitHub when the edit
  arrives, meets the minimum approver permission, and self-approval is
  refused as for the command. It is bound to the exact SHA written next to
  it: a box for a commit that is no longer the head is ignored, since the
  comment already shows the newer commit. Only an edit of the App's own
  comment counts; a look-alike comment written by someone else, or an edit
  made by the App itself, is ignored. A refused tick is unticked again and
  the refusal is explained, and audited like any refused approval.
- The approver's repository permission is fetched live from GitHub at that
  moment. Default minimum: `maintain` on organization repositories, `admin` on
  user-owned ones (`trust.minApproverPermission` can set `write`, `maintain`
  or `admin`). Authors cannot approve their own pull requests unless
  `trust.allowSelfApproval` is set.
- Refused approvals and refused requests from GitHub are audited within
  bounds (AUDIT-007). On a public repository anyone can comment or press a
  button, so a refusal of someone below `write` is not audited: it is
  logged, at most 20 lines a minute and then one per hundred, with a summary
  of each minute's count (`outsider_refusals_summary`). A refusal of someone
  with `write` or more is audited once per person, pull request and commit;
  repeating it on the same commit adds no record.
- A new push supersedes the review and invalidates its approval atomically.
- Authorization is checked again when execution starts and at every stage
  boundary, and the publication step checks that the reviewed commit is still
  the head. A result for an old commit is never published.
- An API token with the `approve` scope approves with the repository's
  minimum approver permission; such tokens can only be created by a
  maintainer signed in to the dashboard, and their creation is audited. Treat
  them like the permission they carry.

These protocols are modelled in TLA+ and the implementation is tested against
the models ([Verification](verification.md)).

## Configuration read from the default branch

The deployment reads `yomorai.config.yaml` from the repository's **default
branch** (or the configuration saved in the dashboard), never from the pull
request. A pull request cannot widen origins, add safe requests, change
budgets or approval rules for its own review. The file is data and is never
executed.

## Production is read-only

The guard (`packages/browser/src/guard.ts`) is installed in the browser
context before the first navigation, and checked with a probe request whose
blocking must be observed — otherwise the execution aborts before production
is contacted (`production_guard_failed`).

- Requests other than GET, HEAD and OPTIONS to a production origin are
  blocked, unless the exact method and URL pattern are in `safeRequests`
  with a reason.
- Production WebSockets are blocked; a browser provider that cannot intercept
  WebSockets fails the execution.
- Top-level navigation outside the environment's origin allowlist is blocked.
- A scenario step that preview showed would send a blocked request is not run
  in production; production stops before it and the rest is preview-only.
- Controls whose accessible name contains a denylisted word (delete, pay,
  send, …) are never activated in production.
- A production authentication profile must be declared `readOnly: true`.
- Blocked requests and navigations are audited.

**Limits.** The guard keys on the HTTP method. A production endpoint that
changes state on GET is not stopped by it. Requests to third-party origins are
not blocked by the production guard (navigation to them is). Yomorai cannot
verify that a "read-only" test identity really is read-only. Preview is not
guarded at all.

## Isolation

- Each execution gets a new browser context, destroyed at the end, on
  failure and on cancellation. Service workers are blocked.
- Credentials and browser state of an authentication profile are decrypted
  only for the execution that uses them, applied only to the profile's
  declared origins (cookies need an exact host match), and never shared
  across repositories, environments or pull requests.
- Profiles are not used for pull requests from forks unless
  `trust.forks.allowAuthenticatedProfiles` is set.
- CAPTCHA and multi-factor challenges are detected and never attempted.
- The code that handles pages holds no GitHub or orchestration credentials;
  only the orchestrator publishes.

## Secrets and prompt privacy

- Deployment secrets are Worker secrets; nothing secret is in
  `wrangler.jsonc` or the repository configuration. Authentication profiles
  are stored in D1 encrypted with AES-256-GCM under `YOMORAI_PROFILE_KEY`,
  with repository, environment and profile as associated data.
- Prompts are built only from allowlisted projections of the pull request
  and of deterministic observations — never raw network headers, cookies or
  storage state. Untrusted text (pull request, DOM text, console messages) is
  wrapped in delimited data blocks with a random boundary, under a fixed
  instruction not to follow it.
- Before a request leaves, every text part is redacted, and a prompt that
  contains a configured secret value is **not sent** (`prompt_blocked`).
- Model output never decides policy: it is schema-validated, may cite only
  stored evidence, and passes the deterministic gate.
- A pull request description can instruct the model that links differences
  to intent. Its proposals count only when code finds the quote in the
  cited item, the element in the difference, and a content word shared by
  the two; never for a pull request from a fork, never over a classifier's
  `confirmed_regression`, and never as the cause of another difference.
- Logs, traces, CLI output, MCP results and published comments pass the
  redactor; published text is escaped against Markdown, HTML and mention
  injection.
- `models.retention` controls what is kept of model calls (default
  `metadata_only`: no prompts or responses).

## Images in pull request comments

With `report.commentImages` on (the default) and a deployment that serves
them, the comment embeds production and preview crops of up to 10 findings.

- Each crop is served at a capability URL: anyone who has the URL can view
  that one image, without signing in, until the evidence it was cut from
  expires. GitHub's image proxy fetches it, and caches (the proxy's among
  them) may keep it for up to 5 minutes.
- Masked, redaction-selected and secret-bearing regions are filled before
  cropping; a screenshot whose regions cannot be determined gets no crop.
- A finding from a scenario that ran with an authentication profile, in
  either environment, gets no crop: a signed-in page shows content no mask
  is known to cover. Its finding keeps links that need a dashboard session.
- `report.commentImages: false` turns crops off for the repository.
- The URL tokens are derived from `SESSION_SECRET`: rotating it breaks
  every existing image link (the comments then show broken images).

## Audit chain

Approvals (granted, denied, revoked, invalidated), execution start, end and
failure, cancellation, supersession, publication and skipped publication,
credential access, configuration changes, blocked navigation and production
requests, rejected deployment URLs, test-candidate decisions and
exports, human sign-in requests, evidence expiry and API token changes are
written to an append-only log. Each record's hash covers the previous one;
the database refuses updates and deletes of the table, and a head row pins the
newest record so truncation is detected. `yomorai audit verify` (or
`GET /api/audit/verify`) recomputes the chain and reports the first break.

A change that is audited (an API token created or revoked, a configuration
saved, an authentication profile stored, the pre-capture setting changed, a
test candidate decided) is written in the same transaction as its record:
both take effect or neither does. Of two decisions on one test candidate made
at the same moment, one is recorded and the other is refused.

Webhook deliveries whose signature does not verify are answered 401 and are
not written to the audit log or anywhere else, because anyone can send them.
They are logged (`webhook_rejected`, with the delivery id reduced to a short
safe token, at most 20 lines a minute and then one per hundred) and counted
per minute (`webhook_rejected_summary`).

`GET /api/audit/verify` walks the whole log, so it answers only a maintainer
of a repository the deployment serves (the repository's approver permission)
or an API token with the `approve` scope. One walk is reused for ten minutes;
the answer's `checkedAt` says when it ran.

Evidence is content-addressed (SHA-256), written once, and verified when read;
a mismatch is reported (`evidence_integrity_failed`) and the finding is marked
unsupported.

## What leaves your account, and when

| Destination | When | What |
|---|---|---|
| GitHub | Always (deployment) | API calls with your App's installation token: reading pull requests, files, configuration, collaborator permission; publishing check runs and comments |
| Your production and preview origins | During a review | Browser and Lighthouse traffic, restricted to the origin allowlists |
| Cloudflare APIs | If configured | Pages / Workers discovery, Workers AI over REST |
| Model providers | Only if you configure a model | Redacted, allowlisted prompts; screenshots for the visual model |
| Your trace destination | Only if you configure one | Redacted spans; prompts and responses only with `retention: full` |

There is no Yomorai-operated endpoint, no telemetry to the project, and no
update check. Webhooks into the deployment are accepted only with a valid
HMAC signature, checked before the body is parsed; replays are deduplicated by
delivery id.

## Residual risks

From the threat model: state-changing GET endpoints; a push landing between
the final head check and the GitHub API call (a window of one API call);
personal data in evidence (use masks, retention and your own storage); a model
provider retaining prompts (use redaction or a self-hosted model); browser
sandbox escapes; and the formal models being bounded abstractions. See
[threat model, section 7](security/threat-model.md).
