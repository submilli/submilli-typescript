import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeAgents } from "../../sdk/test/fake-agents.ts";
import { runPi, program } from "../examples/lookup.ts";
import { createSubmilliExtension, discoverCustomerTools } from "@submilli/pi";

import { Type } from "typebox";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

const parameters = Type.Object({ id: Type.String() });
const outputSchema = Type.Object({ total: Type.Number() });
const declaration = { name: "lookup", input_schema: parameters, output_schema: outputSchema };

async function lookup(
  backend: ReturnType<FakeAgents["backend"]>,
  scenario: "ok" | "blocked" | "invalid" | "failed" | "mapped" = "ok",
  existingId?: string,
) {
  const submilli = createSubmilliExtension({
    backend, allowTools: ["lookup"], ...(existingId && { sessionId: existingId }),
    ...(scenario === "mapped" && { outputMappings: { lookup: { schema: outputSchema, map: result => result.details } } }),
  });
  let calls = 0;
  const hooks: string[] = [];
  const customer: ExtensionFactory = pi => {
    pi.on("tool_call", event => {
      hooks.push(event.toolName);
      if (scenario === "blocked" && event.toolName === "lookup") return { block: true, reason: "Rejected" };
    });
    pi.registerTool({
      name: "lookup", description: "Read an order", label: "Lookup", exposure: "codemode",
      parameters: { ...parameters, description: undefined },
      outputSchema: { ...outputSchema, description: undefined },
      async execute(_id, args) {
        calls++;
        if (args.id !== "42" || scenario === "failed") throw new Error("private failure");
        const total = scenario === "invalid" ? "wrong" : 45;
        return {
          content: [{ type: "text", text: "private display text" }], details: { total },
          ...(scenario !== "mapped" && { structuredContent: { total } }),
        };
      },
    });
  };
  const result = await runPi(submilli, customer);
  return { ...result, calls, hooks };
}

for (const scenario of ["ok", "blocked", "failed", "invalid", "mapped"] as const) {
  test("Pi callback: " + scenario, async () => {
    const endpoint = new FakeAgents();
    endpoint.programs.set(program, [["lookup", { id: "42" }]]);
    endpoint.repeat = true;
    const { calls, messages, tools, hooks } = await lookup(endpoint.backend(), scenario);
    assert.equal(tools.filter(t => t.startsWith("submilli__")).length, 6);
    assert.deepEqual(hooks, ["submilli__typescript__execute", "lookup"]);
    assert.equal(calls, scenario === "blocked" ? 0 : 1);
    assert.equal(endpoint.replies.length, 2);
    assert.deepEqual(endpoint.replies[0], endpoint.replies[1]);
    const reply = endpoint.replies[0]!;
    if (scenario === "ok" || scenario === "mapped") {
      assert.deepEqual(reply.value, { total: 45 });
      assert.match(JSON.stringify(messages[0]?.content), /45/);
    } else {
      assert.equal(reply.ok, false);
      if (scenario === "blocked") assert.equal((reply.error as { kind: string }).kind, "denied");
    }
    assert.doesNotMatch(JSON.stringify(endpoint.requests.map(r => r.body)), /private display text|private failure/);
    const declarations = endpoint.requests[0]?.body?.tools as { name: string }[];
    assert.deepEqual(declarations.map(t => t.name), ["lookup"]);
  });
}

test("Pi validation and the live callable set guard nested dispatch", async () => {
  for (const call of [["lookup", {}], ["absent", {}], ["submilli__typescript__execute", {}]] as [string, {}][]) {
    const endpoint = new FakeAgents();
    endpoint.programs.set(program, [call]);
    const { calls } = await lookup(endpoint.backend());
    assert.equal(calls, 0);
    assert.equal(endpoint.replies[0]?.ok, false);
  }
});

test("only explicitly approved and callable customer tools are declared", () => {
  const names = ["lookup", "submilli__typescript__execute", "private", "inactive"];
  const declarations = discoverCustomerTools({
    getActiveTools: () => names.slice(0, 3),
    getAllTools: () => names.map(name => ({
      name, description: name, parameters: {}, exposure: "direct" as const,
    })) as ReturnType<import("@earendil-works/pi-coding-agent").AgentSession["getAllTools"]>,
  }, {
    allowTools: ["lookup", names[1]!, "inactive"],
    contractVersions: Object.create({ lookup: "inherited" }),
  });
  assert.equal(declarations[0]?.contract_version, undefined);
  assert.deepEqual(declarations.map(t => t.name), ["lookup"]);
});

test("Pi reattaches even when JSON omits undefined schema metadata", async () => {
  const endpoint = new FakeAgents();
  endpoint.programs.set(program, [["lookup", { id: "42" }]]);
  const unrelated = { name: "unrelated", input_schema: true, output_schema: false };
  endpoint.tools = [declaration, unrelated];
  const { calls, session } = await lookup(endpoint.backend(), "ok", "s1");
  assert.deepEqual(session.pinnedTools?.[1], unrelated);
  assert.equal(calls, 1);
  assert.equal(endpoint.requests[0]?.path, "/v1/sessions/s1/external");
  assert.ok(!endpoint.requests.some(r => r.path.includes("/channels/")));
});

test("attachment refuses new tools and changed customer contracts before any effect", async () => {
  for (const pins of [[], [{ ...declaration, contract_version: "v1" }],
    [{ ...declaration, input_schema: { type: "object" } }], [{ ...declaration, output_schema: { type: "number" } }]]) {
    const endpoint = new FakeAgents();
    endpoint.tools = pins;
    endpoint.programs.set(program, [["lookup", { id: "42" }]]);
    const { calls } = await lookup(endpoint.backend(), "ok", "s1");
    assert.equal(calls, 0);
    assert.equal(endpoint.replies[0]?.ok, false);
  }
});

test("aborting during Pi approval does not record a denial", async () => {
  const { answer } = await import("../src/customer.ts");
  const controller = new AbortController();
  const context = {
    tools: [{ name: "lookup", parameters, outputSchema }],
    async executeTool() {
      controller.abort();
      return { isError: true, result: { content: [], details: {} } };
    },
  } as unknown as import("@earendil-works/pi-coding-agent").ExtensionToolContext;
  const call = { tool: "lookup", args: { id: "42" }, executionId: "r", callId: "c" };
  const pins = JSON.parse(JSON.stringify([declaration]));
  await assert.rejects(answer(call, context, controller.signal, { allowTools: ["lookup"] }, pins), { name: "AbortError" });
});

test("a blocked entry callback is denied through Pi without model fallback", async () => {
  const endpoint = new FakeAgents();
  endpoint.entry = {
    entry_decision: "selected", entry_function: { name: "order", revision: "7", stage: "trial" },
  };
  endpoint.programs.set("entry", [["lookup", { id: "42" }]]);
  const { calls, hooks, modelCalls } = await lookup(endpoint.backend(), "blocked");
  assert.equal(calls, 0);
  assert.equal(modelCalls, 0);
  assert.deepEqual(hooks, ["submilli__typescript__entry", "lookup"]);
  assert.equal(endpoint.replies[0]?.ok, false);
});

test("all selects only eligible application tools, including deferred ones", () => {
  const active = ["lookup", "private", "model", "read", "submilli__typescript__execute"];
  const pi = {
    getActiveTools: () => active,
    getAllTools: () => [...active, "later", "inactive"].map(name => ({
      name, description: name, parameters: {}, exposure:
        name === "private" ? "hidden" : name === "model" ? "model-only" : name === "later" ? "deferred" : "direct",
    })) as ReturnType<import("@earendil-works/pi-coding-agent").AgentSession["getAllTools"]>,
  };
  assert.deepEqual(discoverCustomerTools(pi, {}).map(t => t.name), ["lookup", "later"]);
  assert.deepEqual(discoverCustomerTools(pi, { allowTools: "all" }).map(t => t.name), ["lookup", "later"]);
  assert.deepEqual(discoverCustomerTools(pi, { allowTools: [] }), []);
});

test("display-only Pi built-ins stay local until a structured mapping is provided", () => {
  const pi = {
    getActiveTools: () => ["write"],
    getAllTools: () => [{
      name: "write", description: "Write", exposure: "direct", parameters: {},
      sourceInfo: { source: "builtin", path: "builtin:write", scope: "temporary", origin: "top-level" },
    }] as ReturnType<import("@earendil-works/pi-coding-agent").AgentSession["getAllTools"]>,
  };
  assert.deepEqual(discoverCustomerTools(pi, {}), []);
  const mapped = discoverCustomerTools(pi, { outputMappings: { write: { schema: Type.Null(), map: () => null } } });
  assert.deepEqual(mapped.map(t => t.name), ["write"]);
});
