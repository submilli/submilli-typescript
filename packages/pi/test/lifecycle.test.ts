import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type ExtensionAPI, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { createSubmilliExtension } from "@submilli/pi";
import { FakeAgents } from "../../sdk/test/fake-agents.ts";
import { runPi, lookup } from "../examples/lookup.ts";

const inputType = "check_order";

test("the first Pi prompt opens with trusted configuration and follow-ups reuse the session", async () => {
  const server = new FakeAgents();
  const config = { variables: { tenant: "abc" }, secrets: { token: "private" } };
  const extension = createSubmilliExtension({
    backend: server.backend(), allowTools: [], inputType, ...config,
  });
  const model = fauxProvider();
  model.setResponses([fauxAssistantMessage("First"), fauxAssistantMessage("Second")]);
  const { transcript, session } = await runPi(extension, () => {}, model, ["Check order 42", "And the total?"]);
  const opens = server.requests.filter(r => r.path.endsWith("/sessions"));
  assert.equal(opens.length, 1);
  assert.ok(opens[0]?.headers.get("idempotency-key"));
  assert.deepEqual(opens[0]?.body, { ...config, input_type: inputType, prompt: "Check order 42", tools: [] });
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
    const extension = createSubmilliExtension({ backend: server.backend(), allowTools: [], inputType, toolAccess: "strict" });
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
  const extension = createSubmilliExtension({ backend: server.backend(), allowTools: [], inputType });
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
  const extension = createSubmilliExtension({ backend: server.backend(), allowTools: [], inputType });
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
  assert.ok(server.requests.every(r => r.method === "GET" || r.path.endsWith("/reports")));
});

test("a saved Pi branch reattaches and never repeats the active entry", async t => {
  const dir = mkdtempSync(join(tmpdir(), "submilli-session-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manager = SessionManager.create(dir, dir);
  const server = selected("active");
  server.programs.set("entry", [["lookup", { id: "42" }]]);
  server.lost = true;
  let calls = 0;
  const tools: ExtensionFactory = pi => {
    pi.registerTool({
      name: "lookup", label: "Lookup", description: "Order", parameters: Type.Object({ id: Type.String() }),
      async execute() {
        calls++;
        return { content: [{ type: "text", text: "Private display" }], details: {}, structuredContent: { total: 45 } };
      },
    });
  };
  const extension = () => createSubmilliExtension({ backend: server.backend(), inputType });
  const first = await runPi(extension(), tools, fauxProvider(), ["42"], manager);
  assert.equal(first.answer, "45");
  assert.equal(first.modelCalls, 0);
  assert.equal(calls, 1);
  assert.equal(server.requests[0]?.headers.get("idempotency-key"), manager.getSessionId());
  assert.deepEqual((server.requests[0]?.body?.tools as { name: string }[]).map(t => t.name), ["lookup"]);
  assert.equal(server.executions.size, 1);
  const events = [...server.reports.values()].map(row => row.activity as Record<string, unknown>);
  assert.deepEqual(events.map(e => e.kind), ["sdk_assistant", "tool", "sdk_assistant"]);
  assert.deepEqual(events[1]?.origin, { kind: "callback", execution_id: "czE.2", call_id: "c1" });
  assert.doesNotMatch(JSON.stringify(events), /Private display/);
  const saved = SessionManager.open(manager.getSessionFile()!);
  const history = saved.getBranch().flatMap(e => e.type === "message" && e.message.role !== "system" ? [e.message] : []);
  assert.deepEqual(history.map(m => m.role), ["user", "assistant", "toolResult", "assistant"]);
  assert.match(JSON.stringify(history[0]), /42/);
  assert.match(JSON.stringify(history[2]), /lookup/);
  assert.match(JSON.stringify(history[3]), /45/);
  const reviewer = fauxProvider();
  reviewer.setResponses([fauxAssistantMessage("Follow-up")]);
  const next = await runPi(extension(), tools, reviewer, ["another question"], saved);
  assert.equal(next.answer, "Follow-up");
  assert.equal(next.modelCalls, 1);
  assert.equal(calls, 1);
  assert.equal(server.requests.filter(r => r.path.endsWith("/sessions")).length, 1);
  assert.equal(server.executions.size, 1);
  assert.equal((Array.from(server.reports.values()).at(-1)?.activity as { kind: string }).kind, "model_request");
  assert.ok(!server.requests.some(r => r.path.endsWith("/finish")));
});

test("schema mismatch suggests just the authorized Function and lets Pi use the same session", async () => {
  const server = new FakeAgents();
  server.entry = { entry_decision: "suggested", suggested_function: { name: "order-total", revision: "7" } };
  const integration = createSubmilliExtension({ backend: server.backend(), inputType });
  const model = fauxProvider();
  let description: string | undefined;
  model.setResponses([context => {
    const execute = getCurrentTools(context.messages).find(t => t.name === "submilli__typescript__execute")!;
    description = execute.description;
    return fauxAssistantMessage(fauxToolCall(execute.name, { code: 'import { orderTotal } from "@functions"; function main() { return orderTotal({ input: 42 }); }' }), { stopReason: "toolUse" });
  }, fauxAssistantMessage("Done")]);
  await runPi(integration, () => {}, model, ["Please check order 42"]);
  assert.match(description!, /@functions\/order-total/);
  assert.match(description!, /declare function orderTotal/);
  assert.equal(server.requests.filter(r => r.path.endsWith("/sessions")).length, 1);
  assert.ok(server.requests.some(r => r.path.endsWith("/s1/external/execute")));
  assert.ok(server.requests.every(r => !r.path.endsWith("/entry")));
});

for (const kind of ["failed", "escalated", "permission_denied", "budget_exhausted"]) {
  test("the entry disposition controls review after a read: " + kind, async () => {
    const server = selected("active");
    server.programs.set("entry", [["lookup", { id: "42" }]]);
    server.failure = { kind, message: "Stopped after lookup" };
    const model = fauxProvider();
    let evidence = "";
    model.setResponses([context => {
      evidence = JSON.stringify(context.messages);
      return fauxAssistantMessage("Reviewed");
    }]);
    let calls = 0;
    await runPi(createSubmilliExtension({ backend: server.backend(), inputType }), pi => {
      pi.registerTool({
        name: "lookup", label: "Lookup", description: "Lookup", parameters: Type.Object({ id: Type.String() }),
        async execute() {
          calls++;
          return { content: [{ type: "text", text: "Private" }], details: {}, structuredContent: { total: 45 } };
        },
      });
    }, model);
    assert.equal(calls, 1);
    const review = kind === "failed" || kind === "escalated";
    assert.equal(model.state.callCount, review ? 1 : 0);
    if (review) {
      assert.match(evidence, /Stopped after lookup/);
      assert.match(evidence, /lookup: completed/);
      assert.doesNotMatch(evidence, /Private/);
    }
  });
}

test("an approval resumes only the admitted execution", async () => {
  const server = selected("active");
  server.stopped = "approval_required";
  const backend = server.backend();
  server.onAdmission = executionId => {
    server.runs.set(executionId, { ...server.runs.get(executionId), status: "finished", result: "42", error: null, console: [],
      entry_outcome: { stage: "active", disposition: "returned" } });
  };
  const result = await runPi(createSubmilliExtension({ backend, inputType }), () => {}, fauxProvider());
  assert.equal(result.answer, "42");
  assert.equal(result.modelCalls, 0);
  assert.equal(server.requests.filter(r => r.path.endsWith("/entry")).length, 1);
});

test("interrupted execution reattaches to the pending call without a new entry", async () => {
  const server = selected("active");
  server.programs.set("entry", [["lookup", { id: "42" }]]);
  const s = await server.backend().open({ deliveryId: "d", inputType, prompt: "42",
    tools: [{ name: "lookup", input_schema: { ...Type.Object({ id: Type.String() }) } }] });
  await assert.rejects(s.invokeEntry({ idempotencyKey: "entry:s1" }), /no onToolCall/);
  const integration = createSubmilliExtension({ backend: server.backend(), sessionId: s.id });
  const result = await runPi(integration, pi => {
    pi.registerTool({
      name: "lookup", label: "Lookup", description: "Lookup", parameters: Type.Object({ id: Type.String() }),
      async execute() { return { content: [], details: {}, structuredContent: { total: 45 } }; },
    });
  }, fauxProvider());
  assert.equal(result.answer, "45");
  assert.equal(result.modelCalls, 0);
  assert.equal(server.requests.filter(r => r.path.endsWith("/entry")).length, 1);
  assert.equal(server.replies.length, 1);
});

test("a timeout requiring reconciliation cannot start model review", async () => {
  const server = selected("trial");
  server.stopped = "reconciliation_required";
  const result = await runPi(createSubmilliExtension({ backend: server.backend(), inputType }), () => {}, fauxProvider());
  assert.equal(result.modelCalls, 0);
  assert.equal(server.executions.size, 1);
  assert.match(result.answer!, /requires reconciliation/);
});

test("only the accepted prompt after all Pi input handlers can start an entry", async () => {
  const server = selected("active");
  const integration = createSubmilliExtension({ backend: server.backend(), inputType });
  const extension = Object.assign((pi: ExtensionAPI) => {
    integration(pi);
    pi.on("input", event => event.text === "42" ? { action: "handled" } : { action: "transform", text: "43" });
  }, { getSession: integration.getSession });
  await runPi(extension, () => {}, fauxProvider(), ["42", "changed"]);
  const opened = server.requests.filter(r => r.path.endsWith("/sessions"));
  assert.deepEqual(opened.map(r => r.body?.prompt), ["43"]);
  assert.equal(server.executions.size, 1);
});

for (const stage of ["active", "trial"] as const) {
  test("recover a committed " + stage + " result missing from the persisted Pi branch", async () => {
    const server = selected(stage);
    const manager = SessionManager.inMemory();
    const extension = () => createSubmilliExtension({ backend: server.backend(), inputType });
    const initial = fauxProvider();
    initial.setResponses([fauxAssistantMessage("Review")]);
    await runPi(extension(), () => {}, initial, ["42"], manager);
    const call = manager.getBranch().find(e => e.type === "message" && e.message.role === "assistant");
    assert.ok(call);
    manager.branch(call.id);
    const reviewer = fauxProvider();
    let evidence = "";
    reviewer.setResponses([context => {
      evidence = JSON.stringify(context.messages);
      return fauxAssistantMessage("Reviewed");
    }]);
    const result = await runPi(extension(), () => {}, reviewer, ["Continue"], manager);
    assert.equal(server.requests.filter(r => r.path.endsWith("/entry")).length, 1);
    assert.ok(server.requests.some(r => r.path.includes("/runs/")));
    assert.equal(result.answer, stage === "trial" ? "Reviewed" : "ok");
    assert.equal(result.modelCalls, stage === "trial" ? 1 : 0);
    if (stage === "trial") assert.match(evidence, /Call history is partial/);
  });
}

test("settled refusal stops automatic review but permits a later user prompt", async () => {
  for (const kind of ["permission_denied", "budget_exhausted"]) {
    const server = selected("active");
    server.failure = { kind, message: "Stopped" };
    const model = fauxProvider();
    model.setResponses([fauxAssistantMessage("Next answer")]);
    const result = await runPi(createSubmilliExtension({ backend: server.backend(), inputType }),
      () => {}, model, ["42", "Something else"]);
    assert.equal(result.answer, "Next answer");
    assert.equal(result.modelCalls, 1);
    assert.equal(server.executions.size, 1);
  }
});

test("a reused tool call ID in another Pi message starts a distinct program", async () => {
  const server = new FakeAgents();
  const model = fauxProvider();
  model.setResponses(["one", "two"].flatMap(code => [
    fauxAssistantMessage(fauxToolCall("submilli__typescript__execute", { code }, { id: "call-0" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]));
  const result = await runPi(createSubmilliExtension({ backend: server.backend() }), () => {}, model, ["A", "B"]);
  assert.equal(server.executions.size, 2);
  assert.ok(result.messages.every(m => !m.isError));
});

test("an interrupted program resumes under its own tool identity with its console", async () => {
  const server = new FakeAgents();
  const manager = SessionManager.inMemory();
  const extension = () => createSubmilliExtension({ backend: server.backend(), toolAccess: "strict" });
  await runPi(extension(), () => {}, undefined, ["lookup"], manager);
  const call = manager.getBranch().find(e => e.type === "message" && e.message.role === "assistant");
  assert.ok(call);
  manager.branch(call.id);
  for (const run of server.runs.values()) run.console = ["from the original program"];
  const reviewer = fauxProvider();
  let evidence = "";
  reviewer.setResponses([context => {
    evidence = JSON.stringify(context.messages);
    return fauxAssistantMessage("Reviewed");
  }]);
  await runPi(extension(), () => {}, reviewer, ["Resume"], manager);
  assert.match(evidence, /submilli__typescript__resume/);
  assert.match(evidence, /from the original program/);
  assert.doesNotMatch(evidence, /submilli__typescript__entry/);
  assert.equal(server.requests.filter(r => r.path.endsWith("/execute")).length, 1);
});

test("a missing customer provider cannot repeat a local answer", async () => {
  const server = selected("active");
  const model = fauxProvider();
  const integration = createSubmilliExtension({ backend: server.backend(), inputType });
  const result = await runPi(integration, pi => {
    pi.on("tool_call", () => { pi.unregisterProvider(model.getModel().provider); });
  }, model, ["42", "Next"]);
  assert.equal(result.transcript.filter(m => m.role === "assistant" && m.stopReason === "stop").length, 1);
  assert.match(JSON.stringify(result.transcript), /Restore your Pi model/);
  assert.equal(server.executions.size, 1);
  assert.equal(model.state.callCount, 0);
});

test("an unconfirmed report never triggers another model request", async () => {
  const server = new FakeAgents();
  const send = server.fetch;
  server.fetch = async (input, init) => new URL(new Request(input, init).url).pathname.endsWith("/reports")
    ? Response.json({ code: "invalid", message: "private" }, { status: 400 }) : send(input, init);
  const model = fauxProvider();
  model.setResponses([fauxAssistantMessage("Done")]);
  const result = await runPi(createSubmilliExtension({ backend: server.backend() }), () => {}, model);
  assert.equal(result.modelCalls, 1);
  assert.match(JSON.stringify(result.transcript), /Could not confirm Submilli activity/);
  assert.doesNotMatch(JSON.stringify(result.transcript), /private/);
});

for (const { route, failure } of ["/entry", "/execute"].flatMap(route =>
  ["lost reply", "unauthorized poll"].map(failure => ({ route, failure })))) {
  test("recover " + route + " after " + failure + " without repeating work on a follow-up", async () => {
    const server = route === "/entry" ? selected("active") : new FakeAgents();
    const send = server.fetch;
    const polling = failure === "unauthorized poll";
    if (polling) server.runningPolls = 1;
    server.fetch = async (input, init) => {
      const response = await send(input, init);
      const path = server.requests.at(-1)?.path;
      if (polling) return path?.includes("/runs/") ? new Response(null, { status: 401 }) : response;
      if (!path?.endsWith(route)) return response;
      return new Response(null, { status: 503, headers: { "retry-after": "0" } });
    };
    const manager = SessionManager.inMemory();
    const extension = () => createSubmilliExtension({ backend: server.backend(), inputType });
    let queued = false;
    const first = await runPi(extension(), pi => {
      pi.on("tool_call", () => {
        if (queued) return;
        queued = true;
        pi.sendUserMessage("Please retry", { deliverAs: "followUp" });
      });
    }, undefined, ["42", "Resume here"], manager);
    assert.ok(queued);
    server.fetch = send;
    const reads = () => server.requests.filter(r => r.path.includes("/runs/")).length;
    const before = reads();
    assert.equal(first.modelCalls, route === "/entry" ? 0 : 1);
    const requests = [...server.reports.values()].filter(r => (r.activity as { kind: string }).kind === "model_request");
    assert.equal(requests.length, first.modelCalls);
    assert.equal(server.executions.size, 1);
    const model = fauxProvider();
    model.setResponses([fauxAssistantMessage("Reviewed")]);
    const recovered = await runPi(extension(), () => {}, model, ["Resume"], manager);
    assert.equal(recovered.answer, route === "/entry" ? "ok" : "Reviewed");
    assert.equal(recovered.modelCalls, route === "/entry" ? 0 : 1);
    assert.equal(reads(), before + 1);
    const followup = fauxProvider();
    followup.setResponses([fauxAssistantMessage("Next")]);
    const next = await runPi(extension(), () => {}, followup, ["Continue"], manager);
    assert.equal(next.answer, "Next");
    assert.equal(reads(), before + 1);
    assert.equal(server.executions.size, 1);
  });
}
