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

## Use Pi with a Runtime Blueprint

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

async function startPi(submilli: ExtensionFactory) {
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    extensionFactories: [orders, submilli],
  });
  await loader.reload();
  return createAgentSession({ resourceLoader: loader });
}

const backend = runtime({ blueprint: "demo" });
const submilli = createSubmilliExtension({
  backend,
  allowTools: ["lookup"],
  toolAccess: "strict",
  systemPrompt: true,
});

const { session } = await startPi(submilli);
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

Keep `orders`, `startPi` and the Pi prompt calls above. Replace the Runtime
backend and extension configuration with the following. Your application
supplies the variables and secrets when it creates the extension. Use a channel
configured for these bindings and keep credentials out of user messages.

```ts
import { agents } from "@submilli/sdk";

const backend = agents({
  baseURL: process.env.AGENTS_URL!,
  token: process.env.AGENTS_TOKEN!,
  space: "acme",
  channel: "orders",
});

const submilli = createSubmilliExtension({
  backend,
  variables: { tenantId: "acme" },
  secrets: { ORDERS_TOKEN: process.env.ORDERS_TOKEN! },
  allowTools: ["lookup"],
  toolAccess: "exclusive",
});
```

### Process a typed order event

For event-driven work, use the Agents backend above and supply the event ID
and typed input separately from the prompt. Use the same delivery ID when
retrying the same event across Pi sessions. If you omit it, the extension
derives one from the Pi session ID.

```ts
const event = { id: "delivery-123", orderId: "42" };
const job = createSubmilliExtension({
  backend,
  allowTools: ["lookup"],
  deliveryId: event.id,
  input: { type: "check_order", data: { orderId: event.orderId } },
});

const { session: worker } = await startPi(job);
try {
  await worker.prompt(`Check order ${event.orderId}.`);
  console.log(job.getSession().entry);
  console.log(worker.getLastAssistantText());
} finally {
  worker.dispose();
}
```

On a new Agents job, an unbound or incompatible entry continues to Pi as usual.
A selected Function runs once through a temporary Pi tool with the pinned
arguments. Pi records the local steps with zero token usage. A successful active
entry answers locally. A successful trial goes to the configured model for review.
A blocked or failed entry stops locally and requires host intervention.
These execution routes are still tested against the Agents fixture.

## Resume a Submilli session

Save `submilli.getSession().id` after the first prompt. To continue later,
create a fresh extension with that ID, the same backend and matching tool
contracts. This example uses the Runtime session from the first example.
It starts a new Pi conversation and reads the previous Submilli execution.
Pi manages its own conversation history separately.

```ts
const resumed = createSubmilliExtension({
  backend: runtime({ blueprint: "demo" }),
  sessionId: process.env.SUBMILLI_SESSION_ID!,
  allowTools: ["lookup"],
  toolAccess: "strict",
});

const { session: next } = await startPi(resumed);
try {
  await next.prompt("Read the last Submilli run and summarize its result.");
  console.log(next.getLastAssistantText());
} finally {
  next.dispose();
}
```

Use `sessionId` in place of `deliveryId`, `input`, `variables` and `secrets`.
Attach only after reconciling pending work. Attachment never invokes a selected
entry again. Disposing Pi leaves the remote session available. When the job is
complete, the host can call `await resumed.getSession().delete()` for Runtime
or explicitly finish an Agents job with its verified outcome.

Pi continues past exceptions in input hooks. If setup fails, the extension
consumes the prompt, displays a generic error and prevents automatic retries.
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

Only allowlisted tools callable from other tools are declared. Pi includes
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

| Mode | Direct calls to allowlisted tools | Other Pi tools |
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
