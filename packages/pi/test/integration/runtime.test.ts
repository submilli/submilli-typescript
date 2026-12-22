import assert from "node:assert/strict";
import { test } from "node:test";
import { runtime } from "@submilli/sdk";
import { ManagedServer, skip } from "../../../sdk/test/integration/server.ts";
import { lookup } from "../../examples/lookup.ts";

test("embedded Pi completes @tools on Runtime", { skip }, async t => {
  const server = await ManagedServer.start();
  t.after(() => server.stop());
  await server.apply("demo", `kind: blueprint
name: demo
default: deny
permissions:
  main:
  - capability: tools.call
    filter: tool == "lookup"
    action: allow
`);
  const backend = runtime({ baseURL: server.url, token: server.token, blueprint: "demo" });
  const { calls, messages, session } = await lookup(backend);
  assert.equal(calls, 1, JSON.stringify({ messages }));
  assert.match(JSON.stringify(messages[0]?.content), /45/);
  const attached = await backend.attach(session.id);
  assert.equal((await attached.lastRun())?.result, "45");
  assert.ok(await attached.delete());
});
