# Proposal: Reply schemas every grammar engine compiles

## Why

Workers AI compiles a `json_schema` response format into a grammar before decoding. For
`@cf/google/gemma-4-26b-a4b-it` (the Free plan's visual model and both plans' default linker, CLASS-020)
it refuses the schemas Yomorai sends with HTTP 400 and error 8007:

- `Failed to compile json grammar: JSON Schema at #/properties/descriptions/items/properties/observationId
  is not supported by xgrammar: constraints pattern, minLength/maxLength cannot be enforced together`
  (visual, classification and intent link: every id is `^[A-Za-z0-9_.:-]+$` with a length of 1 to 64);
- `Grammar error: Unknown format: starts_with` (intent: zod's `startsWith('/')` emits a non-standard
  `format`).

Reproduced live on 2026-12-04: gemma refused all four reply schemas (intent link once compiled and once
did not, so the refusal depends on the serving replica). On today's code every gemma call that sends
`json_schema` fails; the linker's 8007 refusals in production, which MODEL-011's fallback to the reasoning
model hid, are this. Other models accepted the same schemas: engines differ per model, so the schema has to
suit the strictest one.

The combinations xgrammar refuses are the ones vLLM's xgrammar backend rejects before compiling
(`has_xgrammar_unsupported_json_features` in `vllm/v1/structured_output/backend_xgrammar.py`, each with an
xgrammar tracking issue): pattern or format with minLength/maxLength (#966, #749), an unknown format
(#967), multipleOf, uniqueItems/contains/minContains/maxContains (#968), propertyNames and patternProperties
combinations (#958 to #961, #964, #965) and allOf with more than one branch (#937).

## What changes

1. **A provider-facing projection of the reply schema (MODEL-018).** `responseSchema` sends
   `compilableSchema(z.toJSONSchema(schema))`: lengths beside a pattern are folded into the pattern when
   that is exact (`^[A-Za-z0-9_.:-]+$` with 1 to 64 becomes `^[A-Za-z0-9_.:-]{1,64}$`) and dropped
   otherwise; unknown formats, multipleOf, the array keywords above and propertyNames are dropped. The
   projection only widens the schema, and it is generic, not a per-model special case.
2. **Validation does not weaken.** Every reply is still parsed against the full zod schema (MODEL-003); a
   malformed or over-long id is still invalid output, repaired (MODEL-010) or reported.
3. **A guard.** `grammarProblems(schema)` lists every refused combination; a contract test requires it to
   be empty for each call site's sent schema, so a new schema field cannot bring the refusal back.
4. **The per-minute rate limit is waited out (MODEL-016).** Workers AI answers HTTP 429 with code 3021,
   "rate limiting: inference request per min rate reached", under about six parallel calls on one model
   (observed 2026-12-04). 3021 is not in the documented error table, but it is the per-minute limit of the
   limits page, which passes; the binding adapter now tries it again with MODEL-016's bounded backoff, as it
   does 3040, 3007 and 3008, instead of failing the call at once. The OpenAI-compatible adapter (Workers AI
   over REST, DeepSeek and any compatible endpoint: what the CLI, MCP server, Action and self-hosters use)
   does the same for HTTP 429 and a 3021 body, waiting as long as `Retry-After` asks, up to 30 s, and
   reports `provider_unavailable` after the last attempt.
5. **One deadline per call (MODEL-016).** Fresh timeouts per attempt plus up to 90 s of waits let one adapter call
   last about four timeouts and more, multiplied again by repairs: against the one-minute review and the Workflow
   step timeouts. Each adapter call now has one deadline, the request's timeout: attempts get what is left, a
   wait that does not fit is not made, and the caller's signal ends a wait at once. `completeJson` gives the
   attempts with one model a budget of `timeoutMs` × (1 + `retries`) (the fallback has its own), so a default
   classification call takes at most 8 min. Configuration refuses a call site whose worst case, with the
   fallback's, exceeds 10 min, and a stage step's model calls stop 20 min into its 25 min timeout, so the
   waves of classification batches in one step end in evidence gaps rather than a failed step.
6. **Untyped nodes (MODEL-018).** A node without `type` that carries string, number, array or object keywords
   (zod's `unrepresentable: 'any'`) is projected and checked like a typed one.

`@cf/qwen/qwen3.8-27b`, the Free plan's reasoning model, refused the intent schema (24 of 24 calls in
another agent's run); bisected live, the cause is the same unknown `starts_with` format: the intent schema
without it compiles on qwen, so the projection covers it.

## Impact

- **Code:** `packages/ai` (`grammar-schema.ts`, `structured.ts`, `adapters.ts` rate-limit retry);
  `packages/adapters-cloudflare` (`ai.ts`, transient codes).
- **Formal:** none. The projection changes what the provider is asked for, not what is accepted:
  classification, approval, budget and cache logic are unchanged.
- **Requirements:** adds MODEL-018; MODEL-003 and MODEL-014 are unchanged.
- **Docs:** `docs/providers.md` records the live check with its date; CHANGELOG.
