# Proposal: Telemetry does not stop a production visit

## Why

A first review of a real site, a Cloudflare Pages site with Cloudflare Web Analytics on, compared nothing. On every page load, Cloudflare's analytics script sends an xhr `POST /cdn-cgi/rum` to the site's own origin. The production guard blocked it, as SCEN-003 requires, and then treated the whole visit as blocked (SCEN-008), so every route counted as "could not be opened in production". One analytics request emptied the review. Two further problems hid this:

- The report said only "the route could not be opened in production". The reason (a `POST /cdn-cgi/rum` blocked by the guard) was in the evidence files and nowhere in the report.
- The printed report said "Exit code: 3" while the process exited 0. The CLI and the report each had their own rule.

## What changes

- **Telemetry (SCEN-012).** Two kinds of guarded production request count as telemetry: `/cdn-cgi/rum` (Cloudflare Web Analytics) and the environment's new `ignoredRequests` (the owner's own telemetry, same shape as `safeRequests`). Telemetry is still blocked and recorded; it is never sent. Only one thing changes: it does not stop its step.
  - A navigation, top-level or a frame (a form submission included), is never telemetry: its response replaces the page.
  - Beacons are not telemetry by default, because a beacon can change server state that a later step shows.
  - The preview run's prediction of where production must stop (SCEN-008) applies the same rule.
  - Every other guarded request stops its step as before.
- **Reasons (SCEN-013).** A scenario not compared because its production run failed or was blocked names why, with the request's method and path, after redaction:
  - in the step outcome;
  - in the guarded step's note, which says "seen in preview; production would block it" when preview predicted the stop;
  - in the not-compared note.

  The terminal report prints these reasons in full, under the scenario table.
- **Exit code (CLI-007).** `review` exits with the code its report states, and `exitCodeFor` in packages/reporting is the only definition:
  - 1 for blocking findings;
  - 3 when no planned scenario was compared in both environments, since such a review gives no assurance;
  - otherwise 0.

  A partial review that compared something exits by its findings and says it is partial. The GitHub Action says when a review finished but compared nothing.
- **Audit and cache.** Every guard block is still audited. Telemetry gets one summary record per execution instead of one record per request. The production-baseline cache key now includes production's `safeRequests` and `ignoredRequests`, which decide whether a capture completes. The key's version goes up, so entries from before are not reused.

## Impact

Changed: `packages/schemas`, `packages/browser`, `packages/engine`, `packages/scenarios`, `packages/reporting`, `apps/cli`, `apps/github-action` and the docs.

Formal models: no `formal/` model covers the guard, because the isolation model leaves page behaviour to the BROWSER-007/008 tests. The cache model treats the key as opaque, so adding fields to it changes no protocol.

Requirements: adds SCEN-012, SCEN-013 and CLI-007.
