import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createSubmilliTools } from "@submilli/pi";
import { FakeAgents } from "../../sdk/test/fake-agents.ts";
import { program, runPi } from "../examples/lookup.ts";

const execute = "submilli__typescript__execute";
const args = { id: "42" };

for (const mode of ["shared", "exclusive", "strict"] as const) {
  test(mode + " controls model declarations, direct calls and nested calls", async () => {
    const endpoint = new FakeAgents();
    endpoint.programs.set(program, [["lookup", args]]);
    const submilli = createSubmilliTools({
      backend: endpoint.backend(), allowTools: ["lookup"],
      // Exercise the default policy for exclusive access.
      ...(mode !== "exclusive" && { toolAccess: mode }),
    });
    let lookups = 0;
    let relays = 0;
    let relayBlocked = false;
    const customer: ExtensionFactory = pi => {
      pi.registerTool({
        name: "lookup", label: "Lookup", description: "Look up an order",
        parameters: Type.Object({ id: Type.String() }), outputSchema: Type.Object({ total: Type.Number() }),
        async execute() {
          lookups++;
          return { content: [], details: {}, structuredContent: { total: 45 } };
        },
      });
      pi.registerTool({
        name: "relay", label: "Relay", description: "Call lookup", parameters: Type.Object({}),
        async execute(_id, _args, _signal, _update, ctx) {
          relays++;
          const nested = await ctx.executeTool("lookup", args);
          relayBlocked = nested.isError;
          return { content: [], details: {} };
        },
      });
    };
    const fake = fauxProvider();
    const visible: string[][] = [];
    // Force calls even if absent from the model's tool declarations.
    fake.setResponses([
      context => {
        visible.push(getCurrentTools(context.messages).map(t => t.name));
        return fauxAssistantMessage(fauxToolCall("lookup", args, { id: "direct" }), { stopReason: "toolUse" });
      },
      fauxAssistantMessage(fauxToolCall("relay", {}, { id: "via_relay" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall(execute, { code: program }, { id: "via_program" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Done"),
    ]);
    const { messages } = await runPi(submilli, customer, undefined, fake);
    const names = visible[0]!;
    assert.ok(names.includes(execute));
    assert.equal(names.includes("lookup"), mode === "shared");
    assert.equal(names.includes("relay"), mode !== "strict");
    if (mode === "strict") assert.equal(names.length, 6);
    assert.equal(messages[0]?.isError, mode !== "shared");
    assert.equal(messages[1]?.isError, mode === "strict");
    assert.equal(relays, mode === "strict" ? 0 : 1);
    assert.equal(relayBlocked, mode === "exclusive");
    assert.equal(lookups, mode === "shared" ? 3 : 1);
    assert.deepEqual(endpoint.replies[0]?.value, { total: 45 });
  });
}
