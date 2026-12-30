# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-30

First release, for embedded Pi (`@earendil-works/pi-coding-agent` 1.10) and `@submilli/sdk` 0.1.2+.

### Added

- `createSubmilliExtension` to install Submilli directly in an embedded Pi session with either a
  Runtime Blueprint or an Agents External Channel backend, exposing `getSession()` and the six
  `submilli__typescript__*` tools (`execute`, `last_run`, `packages__search`, `packages__docs`,
  `builtins__list`, `builtins__docs`). The first user prompt opens or attaches the Submilli
  session (using Pi's session ID as the delivery ID) and follow-up prompts reuse it. Configure
  `variables`, `secrets`, an optional `inputType`, or `sessionId` on the extension.
- Local Agents External Channel entry execution and session recovery through Pi hooks: active
  entries answer without a customer model request, while trials, escalations, and settled
  failures continue to the configured Pi model for review, and denials, exhausted budgets, or
  uncertain executions block automatic handoff. Saved Pi branches persist the Agents session
  binding to reattach, follow pending or approval-waiting executions, recover undelivered
  results, and report assistant and tool activity automatically. The Agents execution protocol
  is provisional.
- Customer tool discovery (`discoverCustomerTools`), schema/contract-version validation
  (`contractVersions`), structured output mappings (`outputMappings`), and access control: offer
  all eligible callable tools by default or restrict them with `allowTools`, and set
  `toolAccess` to `exclusive` (default, offered tools only via Submilli callbacks), `shared`
  (retain direct Pi access), or `strict` (expose only the six Submilli tools directly).
- System prompt guidance and trusted Agents External Channel instructions appended to Pi's
  structured system prompt sections by default; set `systemPrompt: false` to disable both
  additions.
