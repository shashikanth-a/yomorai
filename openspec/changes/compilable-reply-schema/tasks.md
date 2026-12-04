# Tasks

## 1. Projection (MODEL-018)

- [x] 1.1 `grammarProblems` lists the keyword combinations xgrammar refuses, with their pointers (MODEL-018).
- [x] 1.2 `compilableSchema`: lengths folded into a single-class pattern or dropped beside a pattern or format; unknown formats, multipleOf, array keywords and propertyNames dropped; subschemas walked by keyword, never by property name (MODEL-018).
- [x] 1.3 `responseSchema` sends the projection; replies are still validated by the full zod schema (MODEL-018, MODEL-003).

## 2. Tests and evidence (MODEL-018)

- [x] 2.1 Contract test: every call site's sent schema has no refused combination, the unprojected schemas had some, and malformed and over-long ids are still rejected (MODEL-018).
- [x] 2.2 Live check on 2026-12-04 over Workers AI REST: gemma, qwen, glm, mistral and deepseek compile every sent schema (MODEL-018).
- [x] 2.3 `docs/providers.md` and CHANGELOG (MODEL-018).

## 3. Rate limit (MODEL-016)

- [x] 3.1 Workers AI code 3021 (per-minute rate limit, HTTP 429) is a transient code, tried again with the bounded backoff; tested (MODEL-016).
- [x] 3.2 The OpenAI-compatible adapter (Workers AI over REST, DeepSeek, any compatible endpoint) waits out HTTP 429 and a 3021 body with the same backoff, honouring `Retry-After` up to 30 s, then reports `provider_unavailable`; tested (MODEL-016).
