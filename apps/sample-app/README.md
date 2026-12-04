# Larkspur Goods sample storefront

A small React storefront for a fictional homeware shop. It is the test subject
for Yomorai: reviews compare a "production" build of this app with a "preview"
build that has one of the variants in `fixtures/variants/` applied, and every
variant has a known, documented set of differences.

The app makes no third-party network requests; its fonts are self-hosted from
`public/fonts`.

## Routes

| Path | What it shows |
| --- | --- |
| `/` | Hero, four featured products |
| `/products` | All products, "Sort by" select, "Open filters" dialog |
| `/products/:id` | Product detail with "Add to cart" (`POST /api/cart`) |
| `/checkout` | Delivery form and order summary, "Place order" (`POST /api/orders`) |
| `/contact` | Contact form (`POST /api/contact`) |
| `/search` | `GET` search form (`?q=`) over the product list |
| `/login` | Email and password sign-in (`POST /api/login`) |
| `/account` | Account details and order history; redirects to `/login` without a session; "Delete account" (`DELETE /api/account`) |
| `/account/mfa` | Six-digit verification code (`POST /api/mfa`) |
| `/captcha-login` | Sign-in form with a CAPTCHA placeholder frame; submitting is disabled |
| `/pricing` | Three plan cards, two illustrations and a comparison table |
| `/journal/index.html` | Static page outside the app: its link leaves through a 300 ms scripted exit transition |
| `/journal/autumn.html` | Static page: a panel slides in over 700 ms and notes arrive 400 ms after load, then `window.__APP_READY__` |
| `*` | Not found |

The route table lives in `src/routes.tsx`; every `fetch` call lives in
`src/lib/api.ts`.

Two pieces of content change on every load by design: the clock in the footer
(`[data-testid="now"]`, updated every second) and the `data-session` attribute
on `<body>`. `window.__APP_READY__` becomes `true` once the first route has
rendered and its data has loaded.

## Test credentials

| What | Value |
| --- | --- |
| Email | `tester@example.com` |
| Password | `correct-horse` |
| Verification code | `424242` |

## Commands

Run from `apps/sample-app` (or with `pnpm --filter @yomorai/sample-app`):

```sh
pnpm build                       # vite build into dist/
pnpm serve --port 4173           # serve dist/ with the local API
pnpm variant baseline --out /tmp/baseline
pnpm variant visual-regression --out /tmp/preview
pnpm typecheck
```

End-to-end tests, from the repository root:

```sh
pnpm exec playwright test -c apps/sample-app/playwright.config.ts
```

## Local server

```sh
node server/serve.mjs --dir <distDir> --port <n> [--sha <40hex>] [--name <label>]
```

| Flag | Meaning |
| --- | --- |
| `--dir` | Directory to serve (default `dist`) |
| `--port` | Port to listen on (default `4173`; `0` picks a free port) |
| `--sha` | Commit identifier returned by `GET /build-id` (default: forty zeros) |
| `--name` | Label sent in the `X-Served-By` response header |

Static files are served with `Cache-Control: no-store`; any unknown path that
does not start with `/api` or `/__` falls back to `index.html`.

| Endpoint | Behaviour |
| --- | --- |
| `GET /build-id` | Plain-text body: the sha |
| `GET /api/cart` | A fixed cart (two lines, total £96.00) |
| `POST /api/cart` | Acknowledges the item; the cart itself never changes |
| `POST /api/orders` | `{ "ok": true, "id": "ord_1" }`; `400` for malformed or incomplete JSON |
| `POST /api/contact` | `{ "ok": true }` |
| `POST /api/login` | Sets `session=<token>; HttpOnly; Path=/; SameSite=Lax`; `401` for wrong credentials |
| `GET /api/account` | Account JSON; `401` without a valid session cookie |
| `DELETE /api/account` | Ends the session |
| `POST /api/mfa` | Accepts `424242` and marks the session as verified; `401` otherwise |
| `GET /api/slow?ms=` | Responds after the given delay (capped at 30 s) |
| `GET /__captcha/*` | Static placeholder page for the CAPTCHA frame |
| `GET /__requests` | JSON array of every request received: `{ method, path, query, time }` |
| `POST /__reset` | Clears the request log and all sessions |

Requests are logged on arrival, so a request the client later aborts still
appears. The two control endpoints (`/__requests`, `/__reset`) are not logged.

The same server is available programmatically:

```js
import { startServer } from './server/serve.mjs';

const server = await startServer({ dir: 'dist', port: 0, sha: 'a'.repeat(40), name: 'production' });
server.url;        // http://127.0.0.1:<port>
server.requests(); // same data as GET /__requests
server.reset();
await server.close();
```

## Variants

Each directory in `fixtures/variants/<name>/` describes one pull request:

- `pr.json` — number, title, description, labels and author.
- `overlay/` — files that replace their counterparts in `apps/sample-app/`
  (same relative paths).
- `expected.json` — the findings a correct review must report.

`fixtures/variants/manifest.json` lists them all.

```sh
node scripts/build-variant.mjs <name|baseline> --out <dir>
```

copies the app source to a temporary directory, applies the overlay, runs
`vite build` there and writes the result to `<dir>`, along with
`<dir>/variant.json` (`{ name, files: [{ path, status }] }`). `baseline` builds
the unmodified app. `buildVariant(name, outDir)` is exported for programmatic
use.

## Deployment

`wrangler.jsonc` deploys `dist/` as static assets with single-page-application
fallback. The API endpoints above exist only in the local server: a deployed
copy serves the static app only, so forms that post to `/api/*` will not work
there.
