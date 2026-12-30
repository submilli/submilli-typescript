// Run one fresh delivery against an existing Agents External Channel.
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createSubmilliExtension } from "@submilli/pi";
import { agents, type AgentsSession, type Backend, type EntryOutcome, type Outcome } from "@submilli/sdk";
import { Type } from "typebox";
import { runPi } from "./lookup.ts";

const scenarios = ["total", "double", "conflict", "missing", "list", "incompatible", "unrelated", "denied"] as const;
type Scenario = typeof scenarios[number];

function task(scenario: Scenario) {
  if (scenario === "list") return { input: { type: "list_orders", data: { limit: 2 } }, prompt: "total" };
  const input = { type: "check_order", data: { id: "42" } };
  if (scenario === "missing") return { input };
  if (scenario === "conflict") return { input, prompt: "total but do not look anything up" };
  return { input, prompt: scenario === "double" ? "double" : "total" };
}

// This local provider can submit a program, review a trial or ask for clarification.
// It doesn't know whether a Function has been learned or activated.
function orderModel(scenario: Scenario) {
  const model = fauxProvider();
  const respond: FauxResponseFactory = context => {
    const message = context.messages.findLast(m => m.role === "toolResult");
    if (!message) {
      if (["missing", "conflict", "list", "incompatible"].includes(scenario)) {
        return fauxAssistantMessage("Please clarify.");
      }
      const expression = scenario === "double" ? "2 * total" : "total";
      const code = `import tools from "@tools";
function main(): number {
  const total = tools.lookup({id: "42"});
  return ${expression};
}`;
      return fauxAssistantMessage(fauxToolCall("submilli__typescript__execute", { code }), { stopReason: "toolUse" });
    }
    const block = message.content[0];
    if (message.isError || block?.type !== "text") return fauxAssistantMessage("Execution failed.");
    const reply = JSON.parse(block.text);
    if (reply.disposition === "review") {
      const completed = reply.calls?.length === 1 && reply.calls[0] === "lookup: completed";
      return fauxAssistantMessage(completed && !reply.warning ? reply.result : "Execution failed.");
    }
    if (reply.disposition === "escalated") return fauxAssistantMessage("Please clarify.");
    if (message.toolName !== "submilli__typescript__execute" || reply.error) return fauxAssistantMessage("Execution failed.");
    return fauxAssistantMessage(scenario === "double" ? reply.result : "The total is " + reply.result);
  };
  model.setResponses([respond, respond]);
  return model;
}

export async function order(backend: Backend<AgentsSession>, scenario: Scenario) {
  const job = task(scenario);
  let lookups = 0;
  let completedLookups = 0;
  let disposition: EntryOutcome["disposition"] | undefined;
  const application: ExtensionFactory = pi => {
    pi.registerTool({
      name: "lookup", label: "Lookup", description: "Read an order total",
      parameters: Type.Object({ id: Type.String() }), outputSchema: Type.Number(),
      async execute(_callId, { id }) {
        lookups++;
        if (id !== "42") throw new Error("Unknown order");
        completedLookups++;
        return { content: [{ type: "text", text: "Order checked" }], details: {}, structuredContent: 7 };
      },
    });
    pi.registerTool({
      name: "notify", label: "Notify", description: "Unrelated notification",
      parameters: Type.Object({}),
      async execute() { throw new Error("Unexpected notification"); },
    });
    if (scenario === "denied") pi.on("tool_call", event => {
      if (event.toolName === "lookup") return { block: true, reason: "Customer refused lookup" };
    });
  };

  const extension = createSubmilliExtension({
    backend: {
      ...backend,
      async open({ prompt: _displayText, ...options }) {
        // Preserve Pi's delivery ID and discovered tools. The displayed JSON is
        // separate from the trusted input and optional first message.
        const remote = await backend.open({ ...options, ...job });
        return {
          ...remote,
          async invokeEntry(options) {
            const result = await remote.invokeEntry(options);
            disposition = result.entryOutcome?.disposition;
            return result;
          },
        };
      },
    },
    toolAccess: "strict", allowTools: ["lookup", "notify"],
    contractVersions: {
      lookup: scenario === "incompatible" ? "v2" : "v1",
      notify: scenario === "unrelated" ? "v2" : "v1",
    },
  });

  // runPi installs both extensions and calls session.prompt() once.
  const { session, answer, modelCalls } = await runPi(extension, application, orderModel(scenario), [JSON.stringify(job)]);
  const outcome = orderOutcome(scenario, answer, lookups, completedLookups, session.entry.kind === "unbound");
  await session.finish(outcome, { idempotencyKey: "finish", customerModelRequests: modelCalls });
  return { session: session.id, entry: session.entry, disposition: disposition ?? null, answer, lookups, modelCalls, outcome };
}

function orderOutcome(
  scenario: Scenario, answer: string | undefined, attempts: number, completed: number, unbound: boolean,
): Outcome {
  if (scenario === "denied") return "failure";
  if (answer === "Please clarify." && attempts === 0) return "inconclusive";
  // A Function can catch a failed lookup and still return the expected number.
  if (attempts !== 1 || completed !== 1) return "failure";
  if (scenario === "double") return answer === "14" ? "success" : "failure";
  if (scenario === "total" || scenario === "unrelated") {
    return answer === "7" || (unbound && answer === "The total is 7") ? "success" : "failure";
  }
  return "failure";
}

if (import.meta.main) {
  const scenario = scenarios.find(name => name === process.argv[2]);
  if (!scenario) throw new Error("Choose " + scenarios.join(", "));
  const { AGENTS_URL: baseURL, AGENTS_TOKEN: token } = process.env;
  if (!baseURL || !token) throw new Error("Set AGENTS_URL and AGENTS_TOKEN for the orders Channel");
  const backend = agents({ baseURL, token, space: "support", channel: "orders" });
  const result = await order(backend, scenario);
  console.log(JSON.stringify(result));
  if (result.outcome === "failure" && !(scenario === "denied" && result.disposition === "denied")) process.exitCode = 1;
}
