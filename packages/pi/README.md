# @submilli/pi

Give an embedded Pi coding agent access to a Submilli session. The same six Pi
tools work with a Runtime Blueprint or an Agents External Channel. Pi owns the
model and runs customer tools locally through its normal validation and hooks.

The Agents execution and callback routes are provisional. The SDK tests use a
local stand-in until the node exposes them. Runtime is tested against Server 0.6.4.

## Try the example

From the TypeScript repository, use Node 22.19+ or 24 and run `npm ci`.
The [example](examples/lookup.ts) uses Pi 1.10.0's fake model provider. It
requires no LLM credentials. Run the entire example against a temporary Runtime
with the directory containing `submilli-server` on PATH.

```sh
npm run test:integration -w @submilli/pi
```

To use a running server instead, set `SUBMILLI_SERVER` and `SUBMILLI_SERVER_TOKEN`.
Register this demo Blueprint and run `npm run example:check -w @submilli/pi`.

```yaml
kind: blueprint
name: demo
default: deny
permissions:
  main:
  - capability: tools.call
    filter: tool == "lookup"
    action: allow
```

The program imports `@tools`, calls `lookup({id:"42"})` and returns `"45"`.
The integration test checks one invocation and reads the result after reattaching.

## Connect a session

```ts
import { runtime, agents } from "@submilli/sdk";
import { createSubmilliTools } from "@submilli/pi";

const backend = runtime({ blueprint: "demo" });
// Or use agents({ baseURL, token, space: "acme", channel: "orders" }).
const submilli = createSubmilliTools({ backend, allowTools: ["lookup"] });
```

Include `submilli.extension` in the resource loader's `extensionFactories`
alongside your own extensions. Create one integration per Pi session. After
Pi initializes, before prompting, bind it to Submilli.

```ts
const session = await submilli.open(pi, { deliveryId, prompt });
// For an existing session, use await submilli.attach(pi, sessionId) instead.
await pi.prompt(prompt);
```

This is a prompt-only example. For typed tasks, the host must inspect
`session.entry` before prompting. The integration only registers tools. It
does not invoke entry Functions, start inference or finish the customer's job.
The host owns session lifetime and the decision to include trusted system
instructions in Pi's context.

The tool names share the prefix `submilli__typescript__`.

| Suffix | Input |
| --- | --- |
| `execute` | `{ code }` |
| `last_run` | `{}` |
| `packages__search` | `{ query? }` |
| `packages__docs` | `{ names: string[] }` |
| `builtins__list` | `{}` |
| `builtins__docs` | `{ names: string[] }` |

## Customer tools and permissions

Only allowlisted tools callable from other tools are declared. Pi includes
active direct tools and callable codemode and deferred tools. The adapter
checks the live callable set again at dispatch and calls `ctx.executeTool`.
Hidden, model-only and Submilli tools are excluded. The Pi adapter for Agents checks schemas and contract versions against the pinned declarations.
For existing Runtime sessions,
supply the same customer tool contracts used at opening.

**Every direct Pi call bypasses Submilli**, including shell, filesystem, MCP
and customer tools exposed directly to the model. The allowlist only governs
access from programs through `@tools`. Use Pi's own exposure settings and
permissions to restrict direct access. Pi can record nested arguments in its
transcript. Keep secrets in local handlers and out of schemas and arguments.

Return `structuredContent` with an output schema or configure an explicit
mapping. Only the resulting JSON is submitted. Display text and private details
stay local unless the mapping deliberately returns them.

```ts
createSubmilliTools({
  backend,
  allowTools: ["lookup"],
  contractVersions: { lookup: "1.0.0" },
  outputMappings: {
    lookup: {
      schema: { type: "number" },
      map: result => (result.details as { total: number }).total,
    },
  },
});
```
