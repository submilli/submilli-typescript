import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, getCurrentTools } from "@earendil-works/pi-ai";
import { createSubmilliExtension } from "@submilli/pi";
import { FakeAgents } from "../../sdk/test/fake-agents.ts";
import { runPi, lookup } from "../examples/lookup.ts";

const input = { type: "check_order", data: { orderId: "42" } };

test("the first Pi prompt opens with trusted configuration and follow-ups reuse the session", async () => {
  const server = new FakeAgents();
  const config = { input, variables: { tenant: "abc" }, secrets: { token: "private" } };
  const extension = createSubmilliExtension({
    backend: server.backend(), allowTools: [], deliveryId: "event-42", ...config,
  });
  const model = fauxProvider();
  model.setResponses([fauxAssistantMessage("First"), fauxAssistantMessage("Second")]);
  const { transcript, session } = await runPi(extension, () => {}, model, ["Check order 42", "And the total?"]);
  const opens = server.requests.filter(r => r.path.endsWith("/sessions"));
  assert.equal(opens.length, 1);
  assert.equal(opens[0]?.headers.get("idempotency-key"), "event-42");
  assert.deepEqual(opens[0]?.body, { ...config, prompt: "Check order 42", tools: [] });
  assert.equal(session.id, "s1");
  assert.equal(model.state.callCount, 2);
  assert.doesNotMatch(JSON.stringify(transcript), /private/);
});

test("a failed open consumes the input without falling through to the model or retrying", async () => {
  const server = new FakeAgents();
  const backend = server.backend();
  let attempts = 0;
  const extension = createSubmilliExtension({
    backend: { ...backend, async open() { attempts++; throw new Error("private"); } }, allowTools: [],
  });
  const model = fauxProvider();
  await assert.rejects(runPi(extension, () => {}, model, ["A", "B"]), /Could not open Submilli/);
  assert.equal(attempts, 1);
  assert.equal(model.state.callCount, 0);
});

function selected(stage: "active" | "trial") {
  const server = new FakeAgents();
  server.entry = { entry_decision: "selected", entry_function: { name: "order", revision: "7", stage } };
  return server;
}

test("an active entry runs through Pi once with zero customer model calls", async () => {
  const server = selected("active");
  server.programs.set("entry", [["lookup", { id: "42" }]]);
  const { calls, transcript, modelCalls } = await lookup(server.backend());
  assert.equal(modelCalls, 0);
  assert.equal(calls, 1);
  assert.equal(server.requests.filter(r => r.path.endsWith("/entry")).length, 1);
  const replies = transcript.filter(message => message.role === "assistant");
  assert.equal(replies.length, 2);
  assert.ok(replies.every(m => m.usage.totalTokens === 0));
  assert.deepEqual(replies.at(-1)?.content, [{ type: "text", text: "45" }]);
});

for (const stage of ["active", "trial"] as const) {
  test(stage + " invokes only once and restores the customer model without the entry tool", async () => {
    const server = selected(stage);
    const extension = createSubmilliExtension({ backend: server.backend(), allowTools: [], input, toolAccess: "strict" });
    const model = fauxProvider();
    let visible: string[] = [];
    model.setResponses([context => {
      visible = getCurrentTools(context.messages).map(t => t.name);
      return fauxAssistantMessage("Reviewed");
    }]);
    const prompts = stage === "active" ? ["Check", "And now?"] : ["Check"];
    const { transcript } = await runPi(extension, () => {}, model, prompts);
    assert.equal(model.state.callCount, 1);
    assert.equal(server.requests.filter(r => r.path.endsWith("/entry")).length, 1);
    assert.equal(visible.length, 6);
    assert.match(JSON.stringify(transcript.at(-1)), /Reviewed/);
  });
}

test("Pi permission denial during a trial never falls through to the customer model", async () => {
  const server = selected("trial");
  const extension = createSubmilliExtension({ backend: server.backend(), allowTools: [], input });
  const model = fauxProvider();
  const { transcript } = await runPi(extension, pi => {
    pi.on("tool_call", () => ({ block: true, reason: "Blocked by host" }));
  }, model, ["Check", "Retry"]);
  assert.equal(model.state.callCount, 0);
  assert.ok(!server.requests.some(r => r.path.endsWith("/entry")));
  assert.match(JSON.stringify(transcript), /did not complete/);
});

test("active replies respect Pi tool_result edits", async () => {
  const server = selected("active");
  const extension = createSubmilliExtension({ backend: server.backend(), allowTools: [], input });
  const { transcript } = await runPi(extension, pi => {
    pi.on("tool_result", () => ({ content: [{ type: "text", text: "Redacted" }] }));
  });
  assert.match(JSON.stringify(transcript.at(-1)), /Redacted/);
});

test("reattaching an existing job never replays its selected entry", async () => {
  const server = selected("active");
  const extension = createSubmilliExtension({ backend: server.backend(), sessionId: "s1", allowTools: [] });
  const model = fauxProvider();
  model.setResponses([fauxAssistantMessage("Resumed")]);
  await runPi(extension, () => {}, model);
  assert.equal(model.state.callCount, 1);
  assert.ok(server.requests.every(r => r.method === "GET"));
});
