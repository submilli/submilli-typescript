import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore, InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import { runtime, type Backend, type Session } from "@submilli/sdk";
import { createSubmilliTools, type PiTools } from "@submilli/pi";

export const program = 'import tools from "@tools"; function main(): string { return String(tools.lookup({id:"42"}).total); }';

export async function lookup<S extends Session>(
  backend: Backend<S>,
) {
  const submilli = createSubmilliTools({ backend, allowTools: ["lookup"] });
  let calls = 0;
  const customer: ExtensionFactory = pi => {
    pi.registerTool({
      name: "lookup", description: "Read an order", label: "Lookup", exposure: "codemode",
      parameters: Type.Object({ id: Type.String() }),
      outputSchema: Type.Object({ total: Type.Number() }),
      async execute(_id, args) {
        calls++;
        if (args.id !== "42") throw new Error("Unknown order");
        return {
          content: [{ type: "text", text: "Order checked" }], details: {}, structuredContent: { total: 45 },
        };
      },
    });
  };
  const result = await runPi(submilli, customer);
  return { ...result, calls };
}

function lookupModel() {
  const fake = fauxProvider();
  fake.setResponses([
    fauxAssistantMessage(fauxToolCall("submilli__typescript__execute", { code: program }, { id: "run_1" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  return fake;
}

export async function runPi<S extends Session>(
  submilli: PiTools<S>, customer: ExtensionFactory, existingId?: string, fake = lookupModel(),
) {
  const models = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsStore: new InMemoryModelsStore(),
    modelsPath: null, allowModelNetwork: false,
  });
  models.registerNativeProvider(fake.provider);
  await models.refresh({ allowNetwork: false });
  const cwd = mkdtempSync(join(tmpdir(), "submilli-lookup-"));
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const loader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, extensionFactories: [customer, submilli.extension],
  });
  await loader.reload();
  const { session: pi } = await createAgentSession({
    cwd, agentDir: cwd, settingsManager, modelRuntime: models, model: fake.getModel(),
    sessionManager: SessionManager.inMemory(cwd), resourceLoader: loader, noTools: "builtin",
  });
  try {
    const prompt = "Check order 42";
    const session = existingId
      ? await submilli.attach(pi, existingId)
      : await submilli.open(pi, { deliveryId: "order-42", prompt });
    if (session.entry.kind === "selected") throw new Error("This example requires a prompt-only session");
    await pi.prompt(prompt);
    const messages = pi.messages.filter(m => m.role === "toolResult");
    return { session, messages, tools: pi.getActiveToolNames() };
  } finally {
    pi.dispose();
    rmSync(cwd, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { messages, calls, session } = await lookup(runtime({ blueprint: "demo" }));
  console.log(messages[0]?.content, { calls, sessionId: session.id });
  await session.delete();
  assert.equal(calls, 1);
  const content = messages[0]?.content[0];
  assert.ok(content?.type === "text" && !messages[0]?.isError);
  assert.equal(JSON.parse(content.text).result, "45");
}
