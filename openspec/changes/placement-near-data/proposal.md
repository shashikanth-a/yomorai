# Proposal: Run review work next to its data

## Why

In a live review on the Cloudflare deployment, every D1, R2 and Durable Object call made from a Workflow step took about 230 to 270 ms, although D1 executed the SQL in about 0.1 ms (D1 query insights). About 38 such calls one after another made the vision preparation take 11 s; compare setup took 3.5 s and publish setup 2.9 s. The review was mostly waiting on the network.

The deployment's D1 database and R2 bucket are in APAC (`wrangler d1 info`: `running_in_region: APAC`, read replication disabled; `wrangler r2 bucket info`: `location: APAC`). A round trip of 230 to 270 ms is what a call from North America to APAC costs, so the steps ran far from the data.

What Cloudflare documents about where the pieces run:

- Smart Placement "only affects the execution of fetch event handlers" and "does not affect RPC methods or named entrypoints"; it says nothing of Workflows. https://developers.cloudflare.com/workers/configuration/placement/
- "By default, a Durable Object is instantiated in a data center close to where the initial `get()` request is made", a location hint is honoured only on the first `get()` of an object, and objects do not move once created. https://developers.cloudflare.com/durable-objects/reference/data-location/
- Every Workflow instance is run by an engine that is a Durable Object. https://blog.cloudflare.com/building-workflows-durable-execution-on-workers/ The Workers types give `WorkflowInstanceCreateOptions` a `locationHint`, "a best-effort geographic placement preference for the Workflow instance".
- D1 sends every query to its primary unless the Sessions API is used with read replication. https://developers.cloudflare.com/d1/best-practices/read-replication/
- An R2 bucket's location is fixed at creation. https://developers.cloudflare.com/r2/reference/data-location/
- Browser Run sessions "open on Cloudflare's global network, close to the incoming request". https://developers.cloudflare.com/browser-run/faq/

Yomorai's repository agent is normally created by the first webhook GitHub delivers for the repository, which reaches Cloudflare near GitHub's servers in North America. The agent creates each review's Workflow instance, and the Workflow creates the review's batch runners. Nothing gives a hint, so nothing keeps a deployment whose data is in APAC from running its reviews in North America; the round trips measured fit that. The placement check below confirms it on a live deployment.

## What changes

1. **Placement check (DEPLOYOPS-013).** `GET /healthz/placement`, behind `SELFTEST_TOKEN` like `/healthz/deep`, reports where the Worker's fetch handler, a Workflow step, a new batch runner and (with `?repository=owner/name`) the repository's agent and its installation's ledger run, each with its measured round trips to D1 and R2 and D1's reported region. The data centre is the `colo` of https://cloudflare.com/cdn-cgi/trace fetched from that code (https://developers.cloudflare.com/speed/troubleshooting/slow-website/); D1's region is `served_by_region` from the result metadata. The Workflow step is measured by a one-step Workflow (`yomorai-placement-probe`), started by the agent the way review Workflows are when a repository is named. The answer carries no secret, identifier or repository name.
2. **Hints for everything created (DEPLOYOPS-014).** A new variable, `YOMORAI_LOCATION_HINT`, names the region; empty (the default), it is the region D1 reports serving from, read once per isolate. Each review's Workflow instance, its batch runners, and any repository agent or installation ledger created from now on are created with it.

## Migration

Existing Durable Objects do not move, and their state cannot be moved by Cloudflare. A repository's agent holds that repository's reviews, approvals and browser sessions, and its in-flight Workflows address it by name; an installation's ledger holds its budget reservations and spend. Recreating either under a new name would lose approvals or budget state, so this change does not. What it changes for an existing deployment:

- Every review's Workflow instance and batch runners are new objects, so every review started after the deploy runs its steps near D1 and R2, wherever the agent is. That is where the measured calls were made.
- The agent and ledger stay where they are. Calls from steps to them (session slots, approvals, ledger reservations) still cross regions, and the agent's own writes to D1 do too. The placement check measures that remaining cost; if it matters, moving them is a separate change (a quiesced copy of their storage to a new name), with its own model of the approval and budget protocols.
- A new installation, or a repository first seen after the deploy, gets its agent and ledger near D1.

## Impact

Changed: `apps/worker` (`placement.ts`, `placement-probe.ts`, the hinted stubs in `index.ts`, `repo-agent.ts`, `engine-ports.ts`, `model-provider.ts`, `ledger.ts` and two lines of `workflow.ts`), `apps/worker/wrangler.jsonc` (the probe Workflow and the variable), the deploy package's binding descriptions, docs. No local or Node path changes.

Formal models: unchanged. Where an object runs changes no approval, execution, budget, isolation, classification or cache decision, and nothing is created, moved or deleted that was not before.

Requirements: adds DEPLOYOPS-013 and DEPLOYOPS-014.
