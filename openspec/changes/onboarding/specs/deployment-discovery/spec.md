# Spec Delta

## ADDED Requirements

### Requirement: Preview origin patterns
ID DEPLOY-007 (critical). A preview origin in the allowlist MAY be `https://*.<host>`, where `*` matches exactly one DNS label (no dot) and `<host>` has at least two labels. A discovered preview URL SHALL be accepted only if its origin equals an exact allowlisted origin or matches a pattern, and only if it is bound to the head SHA (DEPLOY-002). Production origins SHALL be exact; a pattern in production SHALL be a configuration error.

#### Scenario: A Cloudflare Pages deployment
- **WHEN** preview origins list `https://*.shop.pages.dev` and Pages reports `https://3f2a1b9c.shop.pages.dev` built from the head SHA
- **THEN** the deployment is accepted

#### Scenario: Deeper or foreign hosts
- **WHEN** a discovered URL is `https://a.b.shop.pages.dev`, `https://shop.pages.dev.evil.example` or `https://evilshop.pages.dev`
- **THEN** it is refused as `origin_not_allowed`

#### Scenario: A pattern in production
- **WHEN** a production origin is a pattern
- **THEN** the configuration is rejected with the field named

### Requirement: A preview must be verifiable
ID DEPLOY-008. A preview discovery source that reports no commit (`static`) SHALL require `readiness.buildIdPath`; without it the configuration SHALL be rejected for a hosted deployment with the reason and the fix, and `yomorai review` SHALL warn that the preview's commit is unverified.

#### Scenario: A static preview without a build identifier
- **WHEN** the default branch's configuration has `static` preview discovery and no `buildIdPath`
- **THEN** the pull request's check says the configuration cannot verify the preview's commit and names `readiness.buildIdPath`, instead of waiting for readiness until the deadline
