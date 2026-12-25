import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agents, ConflictError, IdempotencyError, RunStateError, runtime, toolResult, type Backend, type PendingCall,
} from "@submilli/sdk";
import { FakeAgents } from "./fake-agents.ts";
import { FakeServer, SERVER, TOKEN } from "./fake-server.ts";

const open = {
  deliveryId: "delivery-1", prompt: "Check order", input: { type: "order", data: { id: "42" } },
  variables: { userId: "u1" }, secrets: { key: "private" },
  tools: [{ name: "lookup", input_schema: { type: "object" }, contract_version: "1.0.0" }],
};
const run = { idempotencyKey: "run-1", pollInterval: 0 };

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { promise, resolve };
}

function fixture(kind: string): { server: FakeAgents | FakeServer; backend: Backend } {
  if (kind === "Agents") {
    const server = new FakeAgents();
    return { server, backend: server.backend() };
  }
  const server = new FakeServer();
  return { server, backend: runtime({ blueprint: "research", token: TOKEN, baseURL: SERVER, fetch: server.fetch }) };
}

for (const kind of ["Runtime", "Agents"]) {
  test(kind + " session: discovery, polling, execution, attach and retry", async () => {
    const { server, backend } = fixture(kind);
    const s = await backend.open(open);
    assert.equal(s.entry.kind, "unbound");
    const request = server.requests[0]!;
    if (kind === "Runtime") {
      assert.deepEqual(request.body, {
        blueprint: "research", variables: open.variables, secrets: open.secrets,
        tools: [{ name: "lookup", input_schema: { type: "object" } }],
      });
      assert.equal(request.headers.has("idempotency-key"), false);
    } else {
      assert.equal(request.headers.get("idempotency-key"), open.deliveryId);
      assert.deepEqual(request.body?.input, open.input);
      assert.equal(request.body?.prompt, open.prompt);
      assert.deepEqual(request.body?.tools, [{ ...open.tools[0], description: "" }]);
    }
    assert.ok((await s.instructions()).prompt);
    assert.ok((await s.searchPackages("jina")).results);
    assert.ok((await s.packageDocs(["@submilli/jina"]))[0]?.found);
    assert.ok((await s.builtins()).namespaces);
    assert.ok((await s.builtinDocs(["JSON"])).results);
    assert.equal(await s.lastRun(), undefined);
    server.runningPolls = 1;
    const first = await s.run("program", run);
    assert.equal(first.result, "ok");
    const attached = await backend.attach(s.id);
    assert.equal((await attached.lastRun())?.result, first.result);
    assert.equal((await attached.run("program", run)).executionId, first.executionId);
    await assert.rejects(attached.run("different", run), IdempotencyError);
    assert.ok(server.requests.every(r => r.headers.get("authorization") === "Bearer " + TOKEN));
  });

  test(kind + " holds the queue through callbacks and skips cancelled work", async () => {
    const { server, backend } = fixture(kind);
    const s = await backend.open(open);
    server.programs.set("lookup", [["lookup", { id: "42" }]]);
    const waiting = gate();
    const release = gate();
    const first = s.run("lookup", {
      ...run, async onToolCall(call) {
        waiting.resolve();
        await release.promise;
        return toolResult.success(call.callId, { total: 45 });
      },
    });
    await waiting.promise;
    const abort = new AbortController();
    const cancelled = s.run("cancelled", { idempotencyKey: "skip", signal: abort.signal });
    abort.abort();
    const second = s.run("next", { idempotencyKey: "next" });
    const codes = () => server.requests.filter(r => r.path.endsWith("/execute")).map(r => r.body?.code);
    assert.deepEqual(codes(), ["lookup"]);
    await assert.rejects(cancelled, { name: "AbortError" });
    release.resolve();
    assert.equal((await first).error, null);
    assert.equal((await second).result, "ok");
    assert.deepEqual(codes(), ["lookup", "next"]);
  });

  test(kind + " abort stops polling without submitting a reply", async () => {
    const { server, backend } = fixture(kind);
    const s = await backend.open(open);
    server.runningPolls = 5;
    const abort = new AbortController();
    const pending = s.run("code", { ...run, signal: abort.signal, pollInterval: 5000 });
    setImmediate(() => abort.abort());
    await assert.rejects(pending, { name: "AbortError" });
    assert.ok(!server.requests.some(r => r.path.includes("/runs/")));
  });
}

test("Agents replays a lost keyed execute and an unacknowledged callback once", async () => {
  const server = new FakeAgents();
  server.lost = server.repeat = true;
  server.programs.set("code", [["lookup", { id: "42" }]]);
  const session = await server.backend().open(open);
  let calls = 0;
  const result = await session.run("code", {
    ...run, onToolCall(call: PendingCall) {
      calls++;
      return toolResult.success(call.callId, { total: 45 });
    },
  });
  assert.equal(result.result, "45");
  assert.equal(calls, 1);
  assert.deepEqual(server.replies[1], server.replies[0]);
  assert.deepEqual(server.requests.filter(r => r.path.endsWith("/execute")).map(r => r.headers.get("idempotency-key")), ["run-1", "run-1"]);
});

test("following an interrupted program reuses the local tool answer", async () => {
  const server = new FakeAgents();
  server.programs.set("code", [["lookup", { id: "42" }]]);
  const session = await server.backend().open(open);
  const abort = new AbortController();
  await assert.rejects(session.run("code", {
    ...run, signal: abort.signal,
    onToolCall(call) {
      abort.abort();
      return toolResult.success(call.callId, { total: 45 });
    },
  }), { name: "AbortError" });
  assert.equal(server.replies.length, 0);
  const [pending] = (await session.inspect()).executions;
  assert.ok(pending);
  const result = await session.follow(pending.executionId, {});
  assert.equal(result.result, "45");
  assert.equal(server.replies.length, 1);
  assert.equal(server.requests.filter(r => r.path.endsWith("/execute")).length, 1);
});

test("Agents preserves selected entries and invokes explicitly without caller arguments", async () => {
  for (const stage of ["trial", "active"]) {
    const server = new FakeAgents();
    const entry = { name: "lookup", stage, revision: "7" };
    server.entry = { entry_decision: "selected", entry_function: entry };
    const session = await server.backend().open(open);
    assert.deepEqual(session.entry, { kind: "selected", ...entry });
    assert.equal(server.requests.length, 1);
    assert.equal((await session.instructions()).system, "Trusted system text");
    assert.equal((await session.invokeEntry(run)).result, "ok");
    assert.deepEqual(server.requests.at(-1)?.body, { expected_sequence: 1 });
    await session.finish("success", { idempotencyKey: "finish" });
    assert.deepEqual(server.requests.at(-1)?.body, { outcome: "success", expected_sequence: 2 });
  }
});

test("Agents refuses missing input, incompatible invocation, stale writes and unknown states", async () => {
  const server = new FakeAgents();
  const backend = server.backend();
  await assert.rejects(backend.open({ deliveryId: "empty" }));
  server.entry = { entry_decision: "incompatible" };
  const s = await backend.open(open);
  assert.equal(s.entry.kind, "incompatible");
  await assert.rejects(s.invokeEntry(run));
  server.sequence++;
  await assert.rejects(s.run("program", run), ConflictError);
  for (const status of ["cancelled", "approval_required", "reconciliation_required", "unknown"]) {
    const current = await backend.attach(s.id);
    server.stopped = status;
    await assert.rejects(current.run("program", { idempotencyKey: status }),
      e => e instanceof RunStateError && e.status === status);
  }
});

test("abort after a local effect keeps the answer for the same keyed retry", async () => {
  const server = new FakeAgents();
  server.programs.set("code", [["lookup", { id: "42" }]]);
  const s = await server.backend().open(open);
  const controller = new AbortController();
  let calls = 0;
  const value = { total: 45 };
  const onToolCall = (call: PendingCall) => {
    calls++;
    call.args.id = "changed";
    controller.abort();
    return toolResult.success(call.callId, value);
  };
  await assert.rejects(s.run("code", { ...run, signal: controller.signal, onToolCall }), { name: "AbortError" });
  assert.equal(server.replies.length, 0);
  value.total = 99;
  assert.equal((await s.run("code", { ...run, onToolCall })).result, "45");
  assert.equal(calls, 1);
});

test("manual Runtime resume verifies ownership before posting any reply", async () => {
  const { backend, server } = fixture("Runtime");
  const first = await backend.open(open);
  const other = await backend.open({ ...open, deliveryId: "other" });
  server.programs.set("code", [["lookup", { id: "42" }]]);
  const pending = await first.execute("code", run);
  assert.equal(pending.status, "suspended");
  const replies = [toolResult.success(pending.calls[0]!.callId, 45)];
  await assert.rejects(other.resume(pending.executionId, replies), /unexpected session/);
  assert.equal(server.requests.filter(r => r.path.endsWith("/resume")).length, 0);
  assert.equal((await first.resume(pending.executionId, replies)).status, "finished");
});

test("Runtime approvals never become tool callbacks or implicit denials", async () => {
  let dispatches = 0;
  let replies = 0;
  const backend = runtime({
    blueprint: "research", baseURL: SERVER, token: TOKEN,
    fetch: async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/v1/sessions") return Response.json({ session_id: "s1" });
      if (url.pathname.endsWith("/resume")) {
        replies++;
        return Response.json({ session_id: "s1", execution_id: "e1", result: null });
      }
      return Response.json({
        session_id: "s1", execution_id: "e1", status: "suspended",
        calls: [
          { kind: "tool", call_id: "t", tool: "lookup", args: {} },
          { kind: "approval", call_id: "a", approval: { approver: "human" } },
        ],
      });
    },
  });
  const session = await backend.open(open);
  const needsApproval = (e: unknown) => e instanceof RunStateError && e.status === "approval_required" && e.body.status === "suspended" && Array.isArray(e.body.calls);
  await assert.rejects(session.run("program", {
    ...run, onToolCall(call) { dispatches++; return toolResult.denied(call.callId, "denied"); },
  }), needsApproval);
  await assert.rejects(session.resume("e1", [toolResult.denied("a", "denied")]), needsApproval);
  assert.equal(dispatches, 0);
  assert.equal(replies, 0);
});

test("both protocols project only public tool fields", async () => {
  for (const kind of ["Runtime", "Agents"]) {
    const { server, backend } = fixture(kind);
    const tool = { ...open.tools[0]!, credentials: "local-only", provider: "local-only" };
    const input = { ...open.input, token: "local-only" };
    await backend.open({ ...open, tools: [tool], input });
    assert.doesNotMatch(JSON.stringify(server.requests[0]?.body), /local-only/);
  }
});

test("Agents finish preserves the original sequence across retries and attachment", async () => {
  const server = new FakeAgents();
  const backend = server.backend();
  const session = await backend.open(open);
  await session.finish("success", run);
  await session.finish("success", run);
  const reattached = await backend.attach(session.id);
  await reattached.finish("success", run);
  await assert.rejects(reattached.finish("failure", run), ConflictError);
  await assert.rejects(reattached.finish("success", { idempotencyKey: "different" }), ConflictError);
  assert.equal(server.sequence, 2);
});

test("Agents rejects malformed terminal responses and preserves explicit null", async () => {
  const server = new FakeAgents();
  const session = await server.backend().open(open);
  const ids = { session_id: session.id, execution_id: "r" };
  for (const fields of [
    { status: "finished" }, { status: "completed", response: {} },
    { status: null }, { status: "completed", response: { status: null, result: null } },
    { result: null, error: "failed" }, { status: "finished", result: 1 },
    { status: "suspended", calls: [] }, { status: "suspended", calls: [{ call_id: "c", kind: "unknown" }] },
  ]) {
    server.runs.set("r", { ...ids, ...fields });
    await assert.rejects(session.retrieve("r"), /invalid|missing/);
  }
  server.runs.set("r", { ...ids, status: "finished", result: null });
  const ok = await session.retrieve("r");
  assert.equal(ok.status, "finished");
  assert.equal(ok.result, null);
  server.runs.set("r", { ...ids, status: "stuck" });
  await assert.rejects(session.retrieve("r"), e => e instanceof RunStateError && !e.message.includes("/v1/runs"));
});

test("Agents idempotency refusals use the native code and fail without retrying", async () => {
  for (const [status, code] of [[400, "idempotency_key_required"], [503, "idempotency_unavailable"]] as const) {
    let requests = 0;
    const backend = agents({
      space: "acme", channel: "orders", token: TOKEN, baseURL: SERVER,
      fetch: async () => {
        requests++;
        return Response.json({ code }, { status, headers: { "retry-after": "0" } });
      },
    });
    await assert.rejects(backend.open(open), e => e instanceof IdempotencyError && e.code === code);
    assert.equal(requests, 1);
  }
});

test("Agents cannot replay a completion at sequence zero", async () => {
  const server = new FakeAgents();
  server.entry.completion = { sequence: 0, expired: false };
  await assert.rejects(server.backend().open(open), /invalid External Channel sequence/);
});

test("Agents preserves a completed envelope without a retained result as a run state error", async () => {
  const server = new FakeAgents();
  const session = await server.backend().open(open);
  server.runs.set("r", {
    session_id: session.id, execution_id: "r", status: "completed", response: { status: "expired" },
  });
  await assert.rejects(session.retrieve("r"), e => e instanceof RunStateError && e.status === "completed");
});

test("Agents can finish a cancelled job on the same handle", async () => {
  const server = new FakeAgents();
  const session = await server.backend().open(open);
  server.stopped = "cancelled";
  await assert.rejects(session.run("program", run), e => e instanceof RunStateError && e.status === "cancelled");
  await session.finish("cancelled", { idempotencyKey: "finish" });
  assert.deepEqual(server.requests.at(-1)?.body, { expected_sequence: 2, outcome: "cancelled" });
});

test("Agents sends prompt hints and exposes suggestions without admitting an entry", async () => {
  const server = new FakeAgents();
  server.entry = { entry_decision: "suggested", suggested_function: { name: "total", revision: "7" } };
  const backend = server.backend();
  const s = await backend.open({ deliveryId: "p", prompt: "total please", inputType: "order" });
  assert.deepEqual(server.requests[0]?.body, { prompt: "total please", input_type: "order", tools: [] });
  assert.deepEqual(s.entry, { kind: "suggested", name: "total", revision: "7" });
  await assert.rejects(s.invokeEntry(run));
  await assert.rejects(backend.open({ ...open, inputType: "order" }));
});

test("Agents refreshes stale reports, replays receipts and preserves the latest sequence", async () => {
  const server = new FakeAgents();
  const session = await server.backend().open(open);
  server.sequence++;
  const opts = { idempotencyKey: "event1", elapsedMs: 5 };
  assert.equal(await session.report({ kind: "sdk_assistant" }, opts), 3);
  const result = await session.run("code", run);
  assert.equal(await session.report({ kind: "sdk_assistant" }, opts), 3);
  await assert.rejects(session.report({ kind: "sdk_assistant" }, { ...opts, elapsedMs: 8 }), ConflictError);
  await session.report({ kind: "sdk_assistant" }, { ...opts, idempotencyKey: "event2" });
  const status = await session.inspect();
  assert.equal(status.sequence, 5);
  assert.deepEqual(status.executions, [{ requestId: run.idempotencyKey, executionId: result.executionId,
    entry: false, status: "completed" }]);
  await session.finish("success", { ...run, customerModelRequests: 0 });
  assert.equal(server.requests.at(-1)?.body?.customer_model_requests, 0);
  assert.equal((await session.inspect()).outcome, "success");
});
