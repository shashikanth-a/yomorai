# Proposal: The local dashboard

## Why

The landing page and the docs say `yomorai serve` opens the dashboard on the local reviews. It did not. The command never gave the server the dashboard's files, and the npm package did not contain them. `/` answered `not_found` from the npm package and from a clone alike.

## What changes

- `yomorai serve` serves the built dashboard beside the API, and prints a link that opens it already signed in. The local server answers that link (`/?token=…`) by setting an HttpOnly cookie and redirecting to `/`, so page scripts never hold the token and every tab is signed in.
- The npm package ships the dashboard. The package smoke test checks that `/` serves it.
- Without a built dashboard (a clone that has not built `apps/web`), the API still starts, with a note that says how to build the dashboard.

## Impact

`apps/cli` and the package build only. Adds CLI-006.
