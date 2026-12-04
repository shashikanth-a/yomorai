# Tasks

## 1. Projection (MODEL-018)

- [x] 1.1 `grammarProblems` lists the keyword combinations xgrammar refuses, with their pointers (MODEL-018).
- [x] 1.2 `compilableSchema`: lengths folded into a single-class pattern or dropped beside a pattern or format; unknown formats, multipleOf, array keywords and propertyNames dropped; subschemas walked by keyword, never by property name (MODEL-018).
- [x] 1.3 `responseSchema` sends the projection; replies are still validated by the full zod schema (MODEL-018, MODEL-003).
- [x] 1.4 A node without `type` is projected and checked like a typed one: its string, number, array and object keywords are folded or dropped and reported the same way; tested (MODEL-018).

## 2. Tests and evidence (MODEL-018)

- [x] 2.1 Contract test: every call site's sent schema has no refused combination, the unprojected schemas had some, and malformed and over-long ids are still rejected (MODEL-018).
- [x] 2.2 Live check on 2026-12-04 over Workers AI REST: gemma, qwen, glm, mistral and deepseek compile every sent schema (MODEL-018).
- [x] 2.3 `docs/providers.md` and CHANGELOG (MODEL-018).

## 3. Rate limit (MODEL-016)

- [x] 3.1 Workers AI code 3021 (per-minute rate limit, HTTP 429) is a transient code, tried again with the bounded backoff; tested (MODEL-016).
- [x] 3.2 The OpenAI-compatible adapter (Workers AI over REST, DeepSeek, any compatible endpoint) waits out HTTP 429 and a 3021 body with the same backoff, honouring `Retry-After` up to 30 s, then reports `provider_unavailable`; tested (MODEL-016).
- [x] 3.3 One deadline per adapter call, the request's timeout: each attempt gets what is left, a wait the rest cannot fit is not made (`provider_unavailable`, saying so), and the caller's signal ends a wait at once; both adapters, tested with a fake clock (MODEL-016).
- [x] 3.4 `completeJson` gives the attempts with one model a budget of the profile's `timeoutMs` × (1 + `retries`), each attempt capped by what is left; the fallback has its own; an aborted call is not tried again. With the default profiles a classification call takes at most 8 min and an intent link at most 6 min, inside the 25 min Workflow step; tested (MODEL-016).
- [x] 3.5 Configuration validation refuses a call site whose `timeoutMs` × (1 + retries), plus the fallback's, exceeds 10 minutes (`MAX_CALL_MS`), at `models.profiles.<site>`; `docs/configuration.md` regenerated, `docs/models.md` explains the bound; tested (MODEL-016).
- [x] 3.6 A Workflow stage step runs its model calls under a deadline 20 minutes into its 25-minute timeout, passed down as the calls' signal; calls still running then become `provider_unavailable` gaps and the step finishes; tested (MODEL-016).
