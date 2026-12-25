# @submilli/sdk

Use a shared TypeScript session API with Submilli Runtime or Agents. The
existing `new Submilli()` Server client remains available. The SDK uses
`fetch` and WebCrypto and has no runtime dependencies.

## Choose a backend

```ts
import { runtime, agents, toolResult } from "@submilli/sdk";

const backend = runtime({ blueprint: "research" });
// To use an External Channel instead, supply the authenticated opener.
// const backend = agents({ baseURL, token, space: "acme", channel: "orders" });

const session = await backend.open({
  deliveryId: "delivery-123",
  input: { type: "check_order", data: { orderId: "42" } },
  prompt: "Check order 42",
  tools: [{
    name: "lookup",
    description: "Read an order",
    input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    output_schema: { type: "number" },
  }],
});

if (session.entry.kind !== "selected") {
  const result = await session.run(
    'import tools from "@tools"; function main(): string { return String(tools.lookup({id:"42"})); }',
    {
      idempotencyKey: "run-1",
      onToolCall(call) {
        if (call.tool !== "lookup") return toolResult.denied(call.callId, "Unavailable");
        return toolResult.success(call.callId, 45);
      },
    },
  );
  console.log(result.result);
}
```

The host retains the task, credentials and handlers. Both backends accept
variables, secrets and tool declarations. Runtime sends the Blueprint and
bindings to Server. It always reports `unbound` and cannot safely retry
session creation after a lost response. Agents requires a typed input or
nonempty prompt. It opens with the delivery ID as the idempotency key and
pins the input, prompt and approved contracts. Use stable, unique visible
ASCII keys without whitespace. Never reuse a delivery key for a different task.

Opening runs no program or model. Supply `inputType` with a nonempty prompt
instead of `input` to try a named Channel schema. Agents treats a string schema
as raw text and parses other prompts as JSON. A mismatch with a compatible
Function returns `suggested` with its name and revision. The caller can read
`@functions/<name>` docs and let its model choose. Other decisions are `unbound`,
`incompatible` and `selected` with a pinned Function name, revision and stage.
Call `session.invokeEntry({ idempotencyKey, onToolCall })` explicitly on a
selected Agents session before executing another program. The backend uses the
original arguments. The host owns trial review and any decision to use a model.
A denial, pending approval or uncertain effect requires resolution before
continuing. Finish an Agents job with `session.finish(outcome, { idempotencyKey })`
using `success`, `inconclusive`, `failure` or `cancelled`. Runtime sessions
instead provide `delete()` and `rebind(secrets)`.

### Session operations

- `backend.attach(id)` reconnects to an existing session. Use the original
  backend configuration, including the matching Blueprint on Runtime.
- `instructions()` returns the execution prompt and tool descriptions.
  Agents also returns trusted `system` instructions separately from user input.
- `searchPackages(query)`, `packageDocs(names)`, `builtins()`,
  `builtinDocs(names)` and `lastRun()` use the bound execution environment.
- `run(code, options)` drives polling and callbacks. For manual control use
  `execute(code, options)`, `retrieve(executionId)` and
  `resume(executionId, replies)`. Supply a stable execution key on every
  start. Writes are serialized per session within one backend instance.
- Pass `signal` to stop local waiting. Remote execution can continue. Retry
  with the original key. The same session handle remembers answered callbacks
  during an interrupted run. Hosts with side effects must persist receipts
  across restarts and handle uncertain outcomes. The SDK cannot undo an effect.
- Failed or denied programs return results. A run awaiting approval or
  reconciliation raises `RunStateError` with its status and response. A stale
  Agents sequence raises a conflict. Reattach and reconcile before proceeding.

### Agents protocol status

Use `inspect()` to read progress and completion, including server-owned
`expired`. Use `follow(executionId, options)` to continue an existing operation.
An entry result includes `entryOutcome`. Report activity with
`report(activity, { idempotencyKey, elapsedMs })` before any explicit finish.
Supply `customerModelRequests` on finish only if all requests were reported.

The native routes start at `/v1/sessions/{id}/external`. POST `/execute`
or `/entry` takes the current `expected_sequence` and an idempotency header.
Only execute takes `code`. GET `/runs/{executionId}` polls. POST
`/runs/{executionId}/resume` submits `results` keyed by call ID. Each response
combines the Server run fields with the updated session `sequence`. GET
`/last-run` returns 204 before any program. GET `/prompt`, `/packages/search`,
`/packages/docs`, `/builtins` and `/builtins/docs` use Server discovery shapes.

## Original Server client

The TypeScript SDK for [submilli-server](https://github.com/submilli/submilli-runtime). It runs
TypeScript programs under a Blueprint's policy, on behalf of a user, from any JavaScript
harness: an agent framework, a job queue, or a script.

```sh
npm install @submilli/sdk
```

It needs Node.js 22 or later (or any runtime with `fetch` and WebCrypto) and submilli-server
0.4.1 or later. It has no dependencies. For the Vercel AI SDK,
[`@submilli/ai-sdk`](https://github.com/submilli/submilli-typescript/tree/main/packages/ai-sdk)
builds on it.

## Get a server

The installer puts `submilli`, the CLI, and `submilli-server` on your `PATH`. Start the
server with a token:

```sh
curl -fsSL https://submilli.ai/install.sh | sh     # macOS and Linux; Windows: irm https://submilli.ai/install.ps1 | iex
export SUBMILLI_SERVER_TOKEN=$(openssl rand -hex 32)
submilli-server &                                  # listens on 127.0.0.1:8128
```

Then register a Blueprint, the policy programs run under. This one allows only computation and
declares the `userId` variable:

```yaml
# blueprint.yaml
kind: blueprint
name: hello
variables:
  userId:
    required: true
default: deny
```

```sh
submilli server blueprint apply blueprint.yaml
```

[Install](https://submilli.ai/docs/install/), [Run the server](https://submilli.ai/docs/server/run-the-server/),
and [Register a Blueprint](https://submilli.ai/docs/server/register-a-blueprint/) cover the
details, and the [Blueprint file reference](https://submilli.ai/docs/reference/blueprint-file/)
lists what a Blueprint can grant: HTTP, files, secrets, model calls, and your own tools.

## Quick start

```ts
import { Submilli } from "@submilli/sdk";

const PROGRAM = `
export function main(): string {
    return \`\${1 + 1}\`;
}
`;

const client = new Submilli();
const session = await client.sessions.create("hello", { variables: { userId: "u_ada" } });
const result = await client.sessions.run(session.id, PROGRAM, { idempotencyKey: "call-1" });
console.log(result.result); // "2"
```

The client reads the server's URL from `$SUBMILLI_SERVER` (default `http://127.0.0.1:8128`) and
its API token from `$SUBMILLI_SERVER_TOKEN`, or from `baseURL` and `token`.

`client.execute(blueprint, code, { variables })` runs one program in a session that ends when it
returns.

## Sessions

A session binds a Blueprint to one user's variables and harness secrets. Programs in it run one
after another and share its files.

```ts
const session = await client.sessions.create("research", {
  variables: { userId: "u_ada" },
  secrets: { GITHUB_TOKEN: token }, // the Blueprint's `harness` secrets
});
const state = await client.sessions.execute(session.id, code, { idempotencyKey: callId });
await client.sessions.rebind(session.id, { GITHUB_TOKEN: newToken });
const last = await client.sessions.lastRun(session.id); // the full console, or undefined
await client.sessions.delete(session.id);
```

**Results, not exceptions.** A program that fails or is denied is a result:

```ts
const result = await client.sessions.run(session.id, code);
if (result.denied) {
  console.log(result.error?.capability, result.error?.source); // e.g. "http.get", "policy"
} else if (result.error) {
  console.log(result.error.kind, result.error.message); // e.g. "compile_error"
} else {
  console.log(result.result, result.console);
}
```

**Durable runs.** On a server with `durable_execution`, an execute still queued or working after
the server's wait answers a `RunningRun`, which `sessions.run` and `runs.complete` poll. A run
that stops without a result, such as one that is `stuck` or `cancelled`, throws `RunStateError`.
Pass a `signal` to give the wait a deadline. `sessions.execute`, `runs.retrieve`, and
`runs.resume` return the current state; use `sessions.run` or `runs.complete` to wait for the
end.

**Idempotency.** Pass an `idempotencyKey` with every execute that may be retried. When the same
request reaches the server twice, the program runs once and the retry gets the recorded result.
`await idempotencyKey(callId)` turns any id, such as a model's tool call id, into a key the
server accepts. It preserves 1–120 visible ASCII characters without whitespace and
uses the SHA-256 digest for all other IDs.

## Your tools in programs

A session can declare the application's own tools. Programs import them as `@tools`, typed from
their schemas, and the server checks each call against the Blueprint's `tools.call` capability:

```ts
import { toolResult, type PendingCall, type ToolDeclaration } from "@submilli/sdk";

const QUERY_ORDERS: ToolDeclaration = {
  name: "query_orders",
  description: "Orders of one customer.",
  input_schema: { type: "object", properties: { customer: { type: "string" } }, required: ["customer"] },
  output_schema: { type: "object", properties: { count: { type: "number" } }, required: ["count"] },
};

async function answer(call: PendingCall) {
  const orders = await db.orders(call.args.customer as string);
  return toolResult.success(call.callId, { count: orders.length });
}

const session = await client.sessions.create("shop", { variables: { userId: "u_ada" }, tools: [QUERY_ORDERS] });
const result = await client.sessions.run(session.id, PROGRAM, { idempotencyKey: "call-1", onToolCall: answer });
```

```ts
import tools from "@tools";

function main(): string {
    return `${tools.query_orders({ customer: "c_42" }).count} orders`;
}
```

- **The loop.** Each call stops the run on the server. `sessions.run` hands the call to
  `onToolCall` and resumes the run with the answer, until the program finishes. The time a run
  waits doesn't count against its time limit.
- **Answers.** `toolResult.success(callId, value)` returns `value` to the program.
  `toolResult.failed(callId, message)` throws `Error` there. `toolResult.denied(callId,
  message)` throws `PermissionDeniedError`, reported with `source: "harness"`.
- **Pausing.** If `onToolCall` throws, the error propagates and the run keeps waiting on the
  server, up to the Blueprint's `tool_call_timeout`. That is how a harness pauses for a person's
  approval. Executing again with the same `idempotencyKey` answers the run's current state, and
  `sessions.run` carries on from the call it waits on.
- **Declarations.** `session.warnings` lists what programs won't see of the declared tools, such
  as a Blueprint that grants no `tools.call`, or a tool whose result is typed `unknown`. The
  server doesn't resolve `$ref`, so pass generated schemas through `inlineRefs`. A tool whose
  input is an empty object is called as `tools.name()`.
- **Lower level.** `runs.resume`, `runs.retrieve`, and `runs.complete` drive a run yourself.
- **Restarts.** With durable execution enabled, the server recovers suspended runs and
  committed tool answers after a restart, preserving call ids. Without durability, a suspended
  run is lost and resuming it throws `UnknownRunError`.
- **Tool retries.** During one `runs.complete`, a repeated call id reuses the answer already
  produced, including when recovery exposes an uncommitted call again. This cache does not
  survive a process restart. Tools with external side effects should deduplicate by
  `PendingCall.callId` themselves.

## Discovery

What a model needs to write programs for a Blueprint:

```ts
const prompt = await client.blueprints.prompt("research"); // tool descriptions for a model
await client.blueprints.searchPackages("research", "github");
const docs = await client.blueprints.packageDocs("research", "@submilli/jina"); // docs.found, docs.text
await client.blueprints.builtins("research");
await client.blueprints.builtinDocs("research", ["Map", "Temporal"]);
```

`sessions.searchPackages` and `sessions.packageDocs` answer the same for one session, including
its `@tools`.

### Batch package documentation

Call `packageDocsBatch(id, names)` on `client.blueprints` or `client.sessions` to fetch several modules in one request. Batch requests use GET with repeated `names[]` query parameters. Results retain input order and duplicates; each entry has `name`, `found`, and `text`. An unknown package has `found: false`, while an unknown blueprint or session fails the request. An empty list returns an empty list.

The existing `packageDocs(id, name)` API remains available and continues using the original GET route. Batch methods and the agent integrations require a server with SUB-2074 support; there is no fallback to individual requests.


## Errors

Every error is a `SubmilliError`:

| Error | When |
| --- | --- |
| `APIConnectionError`, `APITimeoutError` | The server couldn't be reached, or didn't answer in time |
| `AuthenticationError` | 401: the token is missing or wrong |
| `UnknownSessionError` | The session ended, usually after its idle timeout. Open a new one |
| `SessionRequiresSecretsError` | The server asks for the session's harness secrets again. `rebind` them; `.required` names them |
| `IdempotencyError` | The server refused the key and ran nothing. `.code` says why |
| `UnknownRunError` | The server no longer holds a suspended run |
| `RunStateError` | The run has no result to return: it is `stuck`, `cancelled`, `aborted` or `indeterminate`, its result expired, or the SDK doesn't know its status. `.status` and `.reason` say which |
| `RunNotSuspendedError`, `UnknownCallError` | A resume that no longer applies. `runs.complete` handles these |
| `UnknownBlueprintError` | No Blueprint of that name |
| `BadRequestError`, `ForbiddenError`, `NotFoundError`, `ConflictError`, `ServiceUnavailableError`, `InternalServerError` | Other refusals, by status |

Each `APIStatusError` carries `status`, `body`, the body's `code`, and the `executionId` it
concerns, when there is one.

## Retries and timeouts

A connection failure, or a 502, 503, or 504, is retried up to `maxRetries` times (default 2),
with backoff and the server's `Retry-After`, but only for requests that are safe to repeat:
reads, deletes, rebinds, resumes, and executes that carry an idempotency key. An execute without
a key and `sessions.create` are never retried. The default timeout is 330 seconds, leaving room
for long-running programs and in-flight idempotent retries waiting for an active run to finish.
Every method takes a `signal`.

```ts
const client = new Submilli({ timeout: 60_000, maxRetries: 0, fetch: myFetch });
```

## Development

This package lives in the [submilli-typescript](https://github.com/submilli/submilli-typescript)
workspace, next to `@submilli/ai-sdk`. See the repository's README for setup, checks, and
releases. In `packages/sdk`:

```sh
npm test                                              # unit tests, against a fake of the HTTP API
SUBMILLI_BIN=/path/to/bin npm run test:integration    # starts its own submilli-server
```

## License

Apache-2.0.
