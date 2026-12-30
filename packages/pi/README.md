# @submilli/pi

Give an embedded Pi coding agent access to a Submilli session. The same six Pi
tools work with a Runtime Blueprint or an Agents External Channel. Pi owns the
model and runs customer tools locally through its normal validation and hooks.

## Try an Agents External Channel

Follow [Embed Pi with External Channels](https://submilli.ai/docs/agents/embedded-pi/)
to configure a disposable `support/orders` Channel and review a learned Function.
The [order example](examples/orders.ts) connects directly to Agents using the
workspace SDK transport. Set `AGENTS_URL` to the workspace base URL and
`AGENTS_TOKEN` to a bearer token with `external_controller` for that Channel.
No Runtime Server or customer model key is needed. A live learner uses its own
granted model.

From this repository's root on Node 24.14.1, install the locked versions of Pi
1.10.0, `@submilli/pi` 0.1.0 and `@submilli/sdk` 0.1.2.

```sh
npm ci --ignore-scripts --no-audit --no-fund --workspace @submilli/pi --workspace @submilli/sdk
node --conditions=submilli-source packages/pi/examples/orders.ts total
```

Each run creates a fresh session and records an outcome. Repeat with `double`.
After activation, expect one lookup, zero model requests and an answer of
`7` or `14`. Try `conflict` or `missing` for escalation, `list` for an unbound
input, `unrelated` or `incompatible` for tool changes and `denied` for a blocked
callback. The demo keeps Pi history in memory. Revoke the test token and clean
up the example resources when done. Closed sessions stay in Agents.

## Try the Runtime example

Runtime is tested against Server 0.6.4.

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

## Use Pi with a Runtime Blueprint

If you already use Pi, add `submilli` to your loader’s `extensionFactories`
alongside your existing extensions. Keep using `session.prompt()` as usual.

This example uses the `demo` Blueprint above and a model configured in Pi.
Set `SUBMILLI_SERVER` and `SUBMILLI_SERVER_TOKEN` for your Runtime server.
The local `lookup` tool stands in for an order database. It exposes the total
as structured data so a Submilli program can read it through `@tools`.

```ts
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runtime } from "@submilli/sdk";
import { createSubmilliExtension } from "@submilli/pi";

const orders: ExtensionFactory = pi => {
  pi.registerTool({
    name: "lookup",
    label: "Lookup",
    description: "Read an order by ID",
    parameters: Type.Object({ id: Type.String() }),
    outputSchema: Type.Object({ total: Type.Number() }),
    async execute(_callId, { id }) {
      if (id !== "42") throw new Error("Unknown order");
      return {
        content: [{ type: "text", text: "Order found" }],
        details: {},
        structuredContent: { total: 45 },
      };
    },
  });
};

const backend = runtime({ blueprint: "demo" });
const submilli = createSubmilliExtension({
  backend,
  allowTools: ["lookup"],
  toolAccess: "strict",
});

const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  extensionFactories: [orders, submilli],
});
await loader.reload();

const { session } = await createAgentSession({ resourceLoader: loader });
try {
  await session.prompt("Use lookup to find the total for order 42.");
  console.log(session.getLastAssistantText());

  await session.prompt("What is twice that total?");
  console.log(session.getLastAssistantText());
  console.log("Submilli session ID", submilli.getSession().id);
} finally {
  session.dispose();
}
```

The first `session.prompt()` discovers the approved Pi tools and opens Submilli
before inference. The second prompt reuses that session. With `strict` access,
Pi can call `lookup` only through a Submilli program. For example, Pi can send
this code to `submilli__typescript__execute` to get `"45"`.

```ts
import tools from "@tools";

function main(): string {
  return String(tools.lookup({ id: "42" }).total);
}
```

## Use an Agents External Channel

Keep the Pi loader and session setup above. Replace the Runtime extension
with an Agents extension.

```ts
import { agents } from "@submilli/sdk";

const submilli = createSubmilliExtension({
  backend: agents({
    baseURL: process.env.AGENTS_URL!,
    token: process.env.AGENTS_TOKEN!,
    space: "acme",
    channel: "orders",
  }),
  inputType: "order_id", // Optional. Omit to let Pi's model decide.
});
```

If the Channel requires `variables` or `secrets`, pass them alongside `backend`.
Keep credentials out of user messages.

### Try a Function on the first prompt

If the Channel declares `order_id` as an integer, replace the prompts in the
`try` block above with these calls.

```ts
await session.prompt("42");
console.log(session.getLastAssistantText());
await session.prompt("What about order 43?");
```

Agents tries only the named schema. A string schema takes the original text.
Other schemas use JSON. In this example the Function receives `{ input: 42 }`.
Pi retains the original user text. The extension uses Pi's session ID for
delivery and takes neither `deliveryId` nor `input`. For an explicit data
object independent of the prompt, wrap the SDK backend's `open` method as in
[orders.ts](examples/orders.ts). Keep Pi's delivery ID and discovered tools.

- An active return yields a local assistant answer with zero customer model
  requests. The task, tool result, nested calls and answer live in Pi's history.
- A trial, escalation or settled failure continues with the customer's model.
  A denial, exhausted budget or uncertain execution blocks automatic handoff.
  Pi polls the admitted execution while Agents awaits approval.
- If the first prompt is instead `"What's the total for order 42?"`, the text
  fails the integer schema. When the binding is compatible, Pi receives the
  Function's description and signature and can use it through `@functions`.
- A prompt without `inputType` or explicit input, an unbound input or an
  incompatible Function leaves the first turn to Pi's model. Later prompts
  always leave Function selection to Pi.

The extension reports assistant activity and tool status automatically, including
callback IDs. It does not send private tool display text or model reasoning in
these reports. Session idle time and Pi shutdown imply no task outcome. Agents
records inactivity as `expired`. Call `await submilli.getSession().finish(...)`
with an explicit outcome and model request count for each completed job.

## Resume a Submilli session

Reopen a saved Pi conversation with the same Agents extension configuration.
A hidden Pi custom entry links the branch to the Agents session. On the next
prompt Pi reattaches and follows pending work by execution ID. If Agents
finished before Pi saved the tool result, Pi retrieves that result without
starting another execution. If a request or poll fails, Pi stops the turn
and blocks further prompts on that handle. Reopen the saved Pi session to
check the receipt. A stuck or uncertain execution needs reconciliation first.
On recovery or after 32 callbacks the model is
warned that its list of prior calls may be incomplete.
An in-memory Pi conversation has no persisted binding. The extension creates
no separate store. A customer tool may run again after a lost reply and process
restart. Use business identifiers, such as a refund ID, to deduplicate writes.

For Runtime, save `submilli.getSession().id` after the first prompt. To resume,
add the saved ID to the extension configuration and use the same Pi setup
with matching tools.

```ts
const submilli = createSubmilliExtension({
  backend: runtime({ blueprint: "demo" }),
  sessionId: process.env.SUBMILLI_SESSION_ID!,
  allowTools: ["lookup"],
  toolAccess: "strict",
});
```

Use `sessionId` in place of `inputType`, `variables` and `secrets`.
Attach only after reconciling pending work. Attachment never invokes a selected
entry again. Disposing Pi leaves the remote session available. When the job is
complete, the host can call `await submilli.getSession().delete()` for Runtime
or explicitly finish an Agents job with its verified outcome.

The extension opens after Pi accepts the prompt, including input transformations
and template expansion. Pi validates its configured model before that step.
If setup fails, the extension aborts the turn before inference and displays
a generic error. It does not automatically retry initialization.
After prompting, `submilli.getSession()` returns the SDK session or throws the
initialization error with its cause. For side effects across process
restarts, persist receipts and reconcile interrupted work before continuing.

## System prompt

By default the extension adds a short Submilli section to Pi's system prompt
after opening or attaching. It explains the selected tool access mode, how to
combine work in a program, and how to handle permission decisions. With Agents,
a separate section contains the trusted instructions returned by the External
Channel. The user prompt stays in the user message. The TypeScript language
guide stays on the execution tool.

To manage all instructions yourself, disable both additions when creating the
integration.

```ts
const submilli = createSubmilliExtension({
  backend,
  allowTools: ["lookup"],
  toolAccess: "exclusive",
  systemPrompt: false,
});
```

This flag leaves tool registration and access checks unchanged. The extension
uses Pi's structured prompt sections. A host that forces a complete system
prompt overrides those sections.

## Submilli tools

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

By default, `allowTools: "all"` offers every eligible callable tool. Supply
a list to restrict exposure, or `[]` to offer none. Agents excludes reserved
names such as `read`. Check your tool schemas and descriptions for secrets
before enabling the extension. Display-only Pi built-ins such as
`write` stay in Pi by default. Supply an output mapping to offer one to Submilli.
In exclusive mode, explicitly listed names are reserved even if ineligible or
absent from a saved session's pinned tools. Pi includes
active direct tools and callable codemode and deferred tools. The adapter
checks the live callable set again at dispatch and calls `ctx.executeTool`.
Hidden, model-only and Submilli tools are excluded. The Pi adapter for Agents checks schemas and contract versions against the pinned declarations.
For existing Runtime sessions,
supply the same customer tool contracts used at opening.

Set `toolAccess` when creating the extension. The default is `"exclusive"`.

```ts
const submilli = createSubmilliExtension({
  backend,
  allowTools: ["lookup"],
  toolAccess: "strict",
});
```

| Mode | Direct calls to offered tools | Other Pi tools |
| --- | --- | --- |
| `shared` | Pi's normal exposure rules | Pi's normal exposure rules |
| `exclusive` | Only through Submilli callbacks | Pi's normal exposure rules |
| `strict` | Only through Submilli callbacks | Only the six Submilli tools are available directly |

The extension hides restricted declarations from the model and blocks calls at
Pi dispatch, including calls nested inside another Pi tool. Approved callbacks
still pass through Pi validation and permission hooks. Keep the Submilli
execution tool active so Pi can apply its declaration filter.

In exclusive mode a separate shell, filesystem or MCP tool can still provide
another way to perform the same action. Use strict mode to restrict all Pi tool
calls. These modes govern Pi tool dispatch. They cannot isolate arbitrary code
run by the host or other extensions. Pi can record nested arguments in its
transcript. Keep secrets in local handlers and out of schemas and arguments.

Return `structuredContent` with an output schema or configure an explicit
mapping. Only the resulting JSON is submitted. Display text and private details
stay local unless the mapping deliberately returns them.

```ts
createSubmilliExtension({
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
