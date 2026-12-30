import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeAgents } from "../../sdk/test/fake-agents.ts";
import { order } from "../examples/orders.ts";

for (const scenario of ["conflict", "missing", "list", "incompatible"] as const) {
  test(`orders: ${scenario} asks for clarification without a lookup`, async () => {
    const server = new FakeAgents();
    const selected = scenario === "conflict" || scenario === "missing";
    if (selected) {
      server.entry = { entry_decision: "selected", entry_function: { name: "order-total", stage: "active", revision: "1" } };
      server.failure = { kind: "escalated", message: "Unsupported instructions" };
    } else if (scenario === "incompatible") {
      server.entry = { entry_decision: "incompatible" };
    }

    const result = await order(server.backend(), scenario);
    const open = server.requests[0]?.body;
    assert.deepEqual(open?.input, scenario === "list"
      ? { type: "list_orders", data: { limit: 2 } }
      : { type: "check_order", data: { id: "42" } });
    assert.equal(open?.prompt, scenario === "missing" ? undefined
      : scenario === "conflict" ? "total but do not look anything up" : "total");
    assert.equal(server.executions.size, Number(selected));
    assert.equal(result.disposition, selected ? "escalated" : null);
    assert.equal(result.lookups, 0);
    assert.equal(result.answer, "Please clarify.");
    assert.equal(result.modelCalls, 1);
    const finish = server.requests.find(r => r.path.endsWith("/finish"));
    assert.equal(finish?.body?.outcome, "inconclusive");
    assert.equal(finish?.body?.customer_model_requests, 1);
  });
}

// The Function catches the failed callback and returns a plausible total anyway.
for (const stage of ["trial", "active"] as const) {
  test(`orders: a caught failed lookup cannot earn a successful ${stage} outcome`, async () => {
    const server = new FakeAgents();
    server.entry = { entry_decision: "selected", entry_function: { name: "order-total", stage, revision: "1" } };
    server.programs.set("entry", [["lookup", { id: "43" }]]);
    const send = server.fetch;
    server.fetch = async (input, init) => {
      const response = await send(input, init);
      if (!response.ok || !String(input).endsWith("/resume")) return response;
      return Response.json({ ...await response.json(), result: "7", error: null,
        entry_outcome: { stage, disposition: stage === "trial" ? "review" : "returned" } });
    };

    const result = await order(server.backend(), "total");
    assert.equal(server.replies[0]?.ok, false);
    assert.equal(result.lookups, 1);
    assert.equal(result.answer, stage === "trial" ? "Execution failed." : "7");
    assert.equal(result.outcome, "failure");
    assert.equal(server.requests.find(r => r.path.endsWith("/finish"))?.body?.outcome, "failure");
  });
}
