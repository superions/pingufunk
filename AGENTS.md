# Pingufunk development

## Purpose

Pingufunk originated from RundfunkArr and is developed as an independent product.
RundfunkArr is a historical origin and comparison source only; it does not define
Pingufunk's architecture, feature scope or acceptance. Preserve attribution and
selectively review useful changes without requiring upstream compatibility.
The active architecture overhaul and KISS realignment use Pingufunk's own
tested contracts. **SQLite and PostgreSQL are equally supported; without
PostgreSQL configuration use SQLite. Neither is a preferred product backend.**
Read any active executable phased contract under `todo/` (when present;
completed historical phased contracts are preserved in Git history) and
the relevant reference documents under `docs/` ([docs/README.md](docs/README.md),
`docs/operations/*`, `docs/development/*`) plus `.agents/WORKFLOW.md` before
changing the relevant behavior. When comparing
upstream behavior or considering a particular fix, verify the referenced
revision rather than assuming that a historical defect or feature difference
still exists.

This guide contains Pingufunk-specific adaptations of useful Myoxus working
practices, not Myoxus's deployment or product architecture. The active user
request determines scope; a plan or skill never supplies deployment permission.

## Architecture and persisted contracts

- Four-pillar architecture (enforced by `scripts/tooling/verify-architecture-boundaries.mjs` and Knip 6; `src/services/` is permanently dissolved):
  - Pillar 1 (`src/metadata/`): source-agnostic metadata facade (TVDB, TMDB,
    `data/shows.json`, Arr metadata). Never imports Pillar 2.
  - Pillar 2 (`src/inventory/`): persistent read-only snapshot of monitored
    Sonarr/Radarr inventory (`ArrSeries`, `ArrEpisode`, `ArrMovie`). Sonarr and
    Radarr remain the sole source of truth for ownership and monitoring.
  - Pillar 3 (`src/catalogue/` + `src/sources/*`): backend-native local
    Mediathek catalogue (`Filmliste-akt.xz` / `Filmliste-diff.xz`), 7 isolated
    source modules (`ard`, `zdf`, `arte`, `srf`, `orf`, `youtube`, `generic`) behind a
    shared error firewall, persistent `SourceEnrichment`, and demand-driven enrichment.
  - Pillar 4 (`src/matching/`, `src/protocol/`, `src/downloads/`,
    `src/orchestration/`, `src/app/api/`, `src/transports/*`): linear
    matching pipeline, Newznab/SAB endpoints, flat `JobSpec`, and protocol
    transports (`mp4`, `hls`, `youtube`).
- `src/server/`: download workers (`worker/{supervisor,job-runner,recovery}.ts`)
  and media processing. `src/lib/`: pure shared infrastructure (auto-redacting
  logger, activity ring buffer, diagnostics runtime, live SSE hub, HLS parser,
  subtitle conversion, config backup). `prisma/`: schema and append-only
  migrations. Check the actual owner before introducing a new abstraction.
- Keep authoritative identity, language, matching, secrets and persistence
  decisions server-side. Prefer an existing structured owner over a second
  parser, XML-rewrite layer or independent client-side business model.
- Preserve shipped IDs, RSS/NZB identity, public categories, queue/history,
  file paths and configuration through an explicit tested transition. Do not
  invent compatibility layers for behavior that never shipped. Do not relabel
  ambiguous content as the requested series, film, episode or language.
- Support a deliberate SQLite or PostgreSQL selection per installation. Never
  automatically switch providers after a connection failure or create a second
  database implicitly. A PostgreSQL cutover is optional and separately approved.
  Missing PostgreSQL configuration selects SQLite; invalid/incomplete PostgreSQL
  configuration does not permit fallback. Infer the provider from a validated
  direct URL or resolved secret file: `postgres:`/`postgresql:` selects PostgreSQL,
  `file:` selects SQLite. An explicit provider is an optional assertion and must
  agree with the URL. Empty, unreadable or conflicting configuration must abort.
- Maintain provider-specific, append-only migration chains and compatible
  generated clients. Preserve historical SQLite SQL; never replay it against
  PostgreSQL or copy its `_prisma_migrations` ledger into the target. Review both
  providers, initialization and real source data together.
- Do not combine the database cutover, new matching semantics, worker replica
  increases and proxy removal into one unreviewable deployment. PostgreSQL alone
  does not make the current in-process download queue safe for multiple replicas.

## Repository workflow

- `origin`: the Pingufunk Forgejo repository; `github`: the public
  `superions/pingufunk` export; `upstream`: `rundfunkarr/rundfunkarr`.
- Protect Pingufunk's shipped contracts on `main`; upstream parity is not a gate.
  **Work directly on `main` by default** (user decision 2026-12-05). Use
  separate topic branches (`codex/<topic>`) only in explicitly justified
  exceptions or on explicit user request.
- Prefer small, coherent commits and causal regression tests.
- Follow `CONTRIBUTING.md`: German documentation, English code/comments and
  Conventional Commit messages. The user-facing README is explicitly maintained
  in both German and English (`README.de.md` and `README.md`).
- Do not push to upstream or open upstream issues/PRs without user direction.
- Preserve unrelated dirty work. Do not reset, clean, force-push or rewrite
  published history to simplify a task. Inspect branch, remotes and changes first.
- Commit and push coherent completed checkpoints directly to `origin/main`
  (or the active exception branch when explicitly used) during long
  implementation tasks. A pushed checkpoint is not a release, deployment or
  proof that another checkout or served bundle changed.
- **Stop on red CI:** Never stack further commits on `main` while the previous
  CI run is failing; diagnose and fix red CI before continuing.
- Keep quantitative architecture and operational invariants current in
  `docs/development/architecture.md` and `docs/operations/database.md`. Never
  introduce schema migrations on large/hot tables (`CatalogueItem`, `Download`,
  `ArrEpisode`) or subsystem rewrites without checking real production callers
  (0 callers → remove under KISS) and obtaining an explicit user decision gate
  with lock, backfill, index-size, timeout and rollback math.
- Generate Prisma clients and other generated artifacts with their actual tools;
  do not hand-edit them. Inspect staged paths for local config, audit artifacts
  and database dumps before committing.
- Keep approved plan scope, dependencies and acceptance criteria intact during
  implementation. Mark completion only after the stated requirements are met;
  report new findings instead of silently weakening the contract. Change that
  contract only in an authorized planning/replanning task.

## Safety and verification

- Development only by default. No production deployment, proxy removal,
  live library searches/grabs, service restarts or database migration without
  explicit authorization for that operation.
- Never commit credentials, private infrastructure details, live API responses,
  real configuration databases, or downloaded media. Use synthetic fixtures,
  ignored local environment files and secret-file support for integrations.
- Do not copy the private proxy source wholesale into this public fork. Extract
  behavior into independently implemented fixes and sanitized regression cases.
- Use Node.js 26 LTS (`.node-version`) and Yarn `4.19.0` (`yarn install --immutable`).
  Run `./scripts/pf check`, `./scripts/pf test --tier fast --tier contract --strict`,
  `./scripts/pf test --suite quality.coverage --strict`, and `./scripts/pf build` as appropriate
  (backed by `test-matrix/`, Vitest 5, Oxlint + `oxlint-tsgolint`, Prettier 3.10,
  TypeScript 7, Next 16.5 with React Compiler, and Prisma 7 with driver adapters).
  Report existing failures separately from regressions caused by a change.
- Frontend verification is desktop-only. No mobile/compact/device tests.
- Tests must mock Sonarr, Radarr, metadata providers and download sources unless
  a specific integration test is separately authorized. Use disposable local
  databases; never connect tests to production.
- Review fork CI before enabling publication: upstream uses Blacksmith runners
  and publishes images. Do not assume the fork has the same runner entitlement.
- Keep integration credentials server-side, redact logs, bound retries/timeouts,
  and fail closed on uncertain series/episode/language matches.
- Database connection URLs are secrets too. Never print them, including DEBUG
  output, errors, subprocess arguments or screenshots. Use ignored local
  environment files or mounted secret files; no credentials in examples.
- A migration must back up, check source integrity, validate semantic data
  equality and rehearse rollback. Never use `migrate reset`, production
  `migrate dev`, automatic truncation, or `db push` as a production migration.
  Resolve the actual DB, schema, instance and role before any authorized write.
- Separate development, disposable test and production runtimes. Do not infer
  hosts, SSH targets, credentials, container names, database versions or a
  particular PostgreSQL access route from another project. Adapt to the
  selected installation's network/volume/secret topology without baking it in.

## Verification and evidence

- **Code review takes precedence over tests (materiality-gated, bounded cycles):**
  - Marginal changes (pure docs/typos, cosmetic CSS/label tweaks, trivial
    single-file fixes with no schema, security, protocol, worker or state risk)
    do **not** require a separate code-review loop; normal self-check and
    relevant gates suffice.
  - Substantive changes — touching database schemas/migrations or hot-table
    queries, security/auth/proxy/CSRF/SSRF/secrets/container scripts,
    matching/Newznab/SAB/sources/worker/filesystem/resume, stateful UI
    architecture (SSE, contexts, dialogs/form state, auth flows),
    CI/release/GHCR workflows, or multi-module refactors — require an
    independent diff code review **before** treating green tests as acceptance.
  - **Cycle cap & escalation:** Max **3 cycles** per substantive packet (target
    1–2) and max **4 cycles** for TODO authoring or final pre-rollout review.
    Only P0/P1 (and real functional P2) findings trigger another cycle — never
    P3/style nitpicks. If P0/P1 remain open after the cap, **stop and escalate
    to the user** instead of continuing to patch.
- Select gates from current `package.json`, `test-matrix/`, tests and workflow definitions.
  Use focused tests for diagnosis (`./scripts/pf vitest run ...`), then the relevant owning
  matrix suite at the coherent milestone. The normal implementation gates are
  `./scripts/pf test --tier fast --tier contract --strict`, `./scripts/pf test --suite database.postgresql --strict`,
  `./scripts/pf lint`, `./scripts/pf typecheck`, and `./scripts/pf build` as appropriate.
- Tests must fail for the actual protected behavior. Status 200, nonempty XML,
  source-string assertions or an always-successful mock are not sufficient proof
  of matching, data preservation or import safety. Assert the consuming contract
  and negative cases. Do not swallow errors or skip product defects for green CI.
- Exercise both supported backends with disposable databases: SQLite runtime
  tests for SQLite and PostgreSQL integration tests for PostgreSQL. Neither
  backend's tests substitute for the other's. Tests must clean up their own
  transactions, files, connections and process trees, not shared data.
- Reuse green evidence until a relevant input changes. Documentation edits,
  committing, pushing or elapsed time do not by themselves invalidate product
  tests. Distinguish new execution, reused evidence and unverified gates honestly.
- Bound long-running tests and builds and identify process ownership before
  termination. Do not kill broad process-name patterns or prune shared caches,
  Docker volumes or other tasks' artifacts to cure a hang.
- Visual changes require desktop-only interaction with the actually served
  development/test bundle, matched before/after route/state screenshots and
  browser-console review. A source edit or unit test is not visual verification.
  Do not trigger real searches, grabs or downloads merely for UI QA.
- For nontrivial changes review inline contracts, units, ordering, cancellation,
  cache invalidation and persistence invariants. Keep useful English comments;
  remove stale rationale rather than narrating obvious code or inventing history.
- Put maintained operational runbooks under `docs/operations/` and development
  references under `docs/development/` (indexed in [docs/README.md](docs/README.md)),
  and keep agent governance under `.agents/WORKFLOW.md`. Any new active
  executable phased contract lives under `todo/` (completed historical contracts
  are removed after closeout and preserved in Git history). Do not add duplicate
  TODO indexes, ledgers or done archives without a need.

## Repository skills

Read the full applicable SKILL.md before acting and any routed reference needed
for the task. These skills are portable project files under `.agents/skills`;
they do not depend on Myoxus scripts, hosts or a global skill installation.

| Task                                                                 | Skill                                                                                        |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Implementation verification, CI gates and evidence reuse             | [pingufunk-test-gates](.agents/skills/pingufunk-test-gates/SKILL.md)                         |
| Served-runtime diagnosis, hangs and stale bundles                    | [pingufunk-dev-runtime](.agents/skills/pingufunk-dev-runtime/SKILL.md)                       |
| Desktop UI changes or visual review                                  | [pingufunk-visual-qa](.agents/skills/pingufunk-visual-qa/SKILL.md)                           |
| Explicit dependency audit, removal or consolidation                  | [pingufunk-dependency-review](.agents/skills/pingufunk-dependency-review/SKILL.md)           |
| OCI release preparation, publication or verification                 | [pingufunk-container-release](.agents/skills/pingufunk-container-release/SKILL.md)           |
| Nontrivial inline TypeScript/TSX, shell or SQL contracts             | [pingufunk-inline-doc](.agents/skills/pingufunk-inline-doc/SKILL.md)                         |
| PostgreSQL implementation, migration rehearsal or authorized cutover | [pingufunk-postgresql-migration](.agents/skills/pingufunk-postgresql-migration/SKILL.md)     |
| Approved plans/raw findings into executable phased TODOs             | [pingufunk-agentic-todo-authoring](.agents/skills/pingufunk-agentic-todo-authoring/SKILL.md) |

The agent workflow and skill conventions are documented in
[.agents/WORKFLOW.md](.agents/WORKFLOW.md). Subagent delegation is
explicitly permitted whenever parallel research, isolated implementation, or
independent verification helps complete the task efficiently and cleanly.
