# Tasks

## 1. Dashboard

- [x] 1.1 `serve` finds the built dashboard (beside the bundle, or apps/web/dist) and prints a link the server exchanges for an HttpOnly cookie (CLI-006). Verify: `[CLI-006]` tests in `apps/cli/src/commands/serve.test.ts` and `verification/conformance/serve-dashboard.integration.test.ts`.
- [x] 1.2 The npm package ships `web/`; `scripts/smoke-npm.ts` checks that `/` serves the dashboard (CLI-006).
