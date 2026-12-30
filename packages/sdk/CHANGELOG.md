# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [0.1.2] - 2026-12-30

### Added

- Shared `runtime()` and `agents()` session backends (`RuntimeSession`, `AgentsSession`,
  `Backend`, `Session`, and supporting types) alongside the existing `Submilli` Server client,
  with per-session write serialization and callback deduplication for interrupted runs. The
  Agents execution protocol is provisional.
- Agents External Channel lifecycle support on `AgentsSession`: `invokeEntry` (with typed
  `EntryOutcome` on `ExecuteResult`), `inspect` (`ExternalState`), `follow`, `report`
  (`Activity`), and `finish` (with optional `customerModelRequests`), plus `inputType` prompt
  schema matching on `open` and `suggested` entry decisions.
- Batch package documentation via `packageDocsBatch(id, names)` on `client.blueprints` and
  `client.sessions`, returning ordered `PackageDocsEntry[]` results. `packageDocs(id, name)`
  retains its existing GET endpoint and behavior. Batch calls require a server with batch
  package documentation support.
- `RunStateError` handling for `approval_required` (suspended policy approvals) and
  `reconciliation_required` states, and `IdempotencyError` recognition for
  `idempotency_key_required` and `idempotency_key_reused`.

### Changed

- `idempotencyKey()` now hashes IDs containing spaces (preserving only visible ASCII without
  whitespace) for compatibility with Agents. Keep the original key when retrying an existing
  Runtime request across this upgrade.
- `APIStatusError` now reads error codes from both Runtime (`error`) and Agents (`code`)
  response fields.

### Fixed

- Retry HTTP 503 responses with `idempotency_in_progress` from older servers while an earlier
  attempt is still running, and reset poll backoff in `runs.complete` (and `sessions.run`)
  after resuming suspended tool calls.
- Track Agents session sequences across `approval_required`, `reconciliation_required`, and
  `cancelled` run responses so subsequent operations and `finish()` use the updated sequence.

## [0.1.1] - 2026-11-01

Published from GitHub Actions through npm trusted publishing. No code changes.

## [0.1.0] - 2026-11-01

First release, for submilli-server 0.4.1 and later.

### Added

- `Submilli`, a client for submilli-server's HTTP API with no dependencies beyond
  `fetch` and WebCrypto: sessions, runs, Blueprint discovery, and one-off runs.
- `sessions.run` and `runs.complete`: drive a run to its end, answering its calls to
  the application's tools with `onToolCall`. A throw leaves the run waiting.
  Running and queued runs are polled.
- `idempotencyKey`, which turns any id into a key the server accepts.
- Typed errors under `SubmilliError`, including `UnknownSessionError`,
  `SessionRequiresSecretsError`, `IdempotencyError`, `UnknownRunError`, and
  `RunStateError`.
- Retries with backoff for requests that are safe to repeat, honoring `Retry-After`.
- `inlineRefs`, for schemas with local `$ref`s.
