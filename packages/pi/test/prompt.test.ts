import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createSubmilliExtension } from "@submilli/pi";
import { runtime, type Backend } from "@submilli/sdk";
import { FakeAgents } from "../../sdk/test/fake-agents.ts";
import { FakeServer, PROMPT, SERVER, TOKEN } from "../../sdk/test/fake-server.ts";
import { runPi } from "../examples/lookup.ts";

const host: ExtensionFactory = pi => {
  pi.on("before_agent_start", ({ systemPromptOptions }) => {
    systemPromptOptions.sections.host = "Preserve the host instructions.";
  });
};

async function observe(
  backend: Backend,
  options: { systemPrompt?: boolean; toolAccess?: "strict" | "shared" } = {},
  existingId?: string,
) {
  const integration = createSubmilliExtension({ backend, allowTools: [], ...options, ...(existingId && { sessionId: existingId }) });
  const fake = fauxProvider();
  let system = "";
  let description: string | undefined;
  fake.setResponses([context => {
    system = getCurrentSystemPrompt(context.messages);
    description = getCurrentTools(context.messages).find(tool => tool.name === "submilli__typescript__execute")?.description;
    return fauxAssistantMessage("Done");
  }]);
  await runPi(integration, host, fake);
  assert.match(system, /Preserve the host instructions/);
  assert.equal(description, PROMPT.prompt);
  assert.ok(!system.includes(PROMPT.prompt));
  assert.ok(!system.includes("Check order 42"));
  return system;
}

test("default prompt keeps Pi's instructions and adds trusted Agents context once", async () => {
  const system = await observe(new FakeAgents().backend());
  assert.match(system, /coding assistant/);
  assert.match(system, /Use Submilli for application tools/);
  assert.equal(system.split("Trusted system text").length, 2);
});

test("attaching a strict session adds the same trusted context with strict routing", async () => {
  const system = await observe(new FakeAgents().backend(), { systemPrompt: true, toolAccess: "strict" }, "s1");
  assert.match(system, /Use only the Submilli tools/);
  assert.match(system, /Trusted system text/);
});

test("opting out leaves both Submilli sections out and retains the execution guide", async () => {
  const system = await observe(new FakeAgents().backend(), { systemPrompt: false });
  assert.doesNotMatch(system, /<submilli>|<submilli_agent>|Trusted system text/);
});

test("Runtime adds guidance without an Agents section", async () => {
  const server = new FakeServer();
  const backend = runtime({ blueprint: "research", token: TOKEN, baseURL: SERVER, fetch: server.fetch });
  const session = await backend.open({ deliveryId: "d", variables: { userId: "u1" } });
  const system = await observe(backend, { toolAccess: "shared" }, session.id);
  assert.match(system, /Prefer Submilli/);
  assert.doesNotMatch(system, /<submilli_agent>/);
});
