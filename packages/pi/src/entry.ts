import { randomUUID } from "node:crypto";
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type TextContent, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentsSession } from "@submilli/sdk";
import { Type } from "typebox";
import { entryTool, type toolAccess } from "./access.ts";
import { answer, type CustomerTools, type Declaration } from "./customer.ts";

// A local Pi response keeps both the pinned invocation and its result in the
// native transcript. Nothing is sent to a provider for these steps.
function localResponse(model: Model<string>, block: TextContent | ToolCall) {
  const stream = createAssistantMessageEventStream();
  const reason = block.type === "toolCall" ? "toolUse" : "stop";
  const message: AssistantMessage = {
    role: "assistant", model: model.id, api: model.api, provider: model.provider,
    content: [block], stopReason: reason, timestamp: Date.now(),
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  stream.push({ type: "start", partial: { ...message, content: [] } });
  if (block.type === "toolCall") {
    stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
    stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: block, partial: message });
  } else {
    stream.push({ type: "text_start", contentIndex: 0, partial: message });
    stream.push({ type: "text_delta", contentIndex: 0, delta: block.text, partial: message });
    stream.push({ type: "text_end", contentIndex: 0, content: block.text, partial: message });
  }
  stream.push({ type: "done", reason, message });
  stream.end(message);
  return stream;
}

interface Entry {
  stage: "active" | "trial";
  tools: Declaration[];
  customer: CustomerTools;
  access: ReturnType<typeof toolAccess>;
  key: string;
  invoke: AgentsSession["invokeEntry"];
}

export async function selectEntry(pi: ExtensionAPI, ctx: ExtensionContext, entry: Entry): Promise<void> {
  const { stage, tools, customer, access, key, invoke } = entry;
  const previous = ctx.model;
  if (stage === "trial" && !previous) throw new Error("Trial review requires a configured Pi model");
  const thinking = pi.getThinkingLevel();
  const callId = randomUUID();
  const provider = "submilli-" + callId;
  let phase: "ready" | "issued" | "invoked" | "closed" = "ready";
  let result: string | undefined;

  pi.registerTool({
    name: entryTool, label: "Submilli entry", description: "Invoke the pinned Function once.",
    exposure: "model-only", parameters: Type.Object({}), executionMode: "sequential",
    reachesTools: () => tools.map(t => t.name),
    async execute(id, _args, signal, _update, context) {
      if (phase !== "issued" || id !== callId) throw new Error("No pending entry");
      phase = "invoked";
      const response = await invoke({
        idempotencyKey: key, signal,
        onToolCall: call => access.dispatch(id, call.tool, () => answer(call, context, signal, customer, tools)),
      });
      if (response.error || response.denied) throw new Error("Submilli entry did not complete");
      return { content: [{ type: "text", text: response.result ?? "null" }], details: {} };
    },
  });
  pi.registerProvider(provider, {
    api: provider, apiKey: "local", baseUrl: "http://localhost:0",
    models: [{
      id: "entry", name: "Submilli entry", input: ["text"], reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192,
    }],
    streamSimple(model) {
      if (phase === "ready") {
        phase = "issued";
        access.allowEntry(callId);
        return localResponse(model, { type: "toolCall", name: entryTool, id: callId, arguments: {} });
      }
      return localResponse(model, { type: "text", text: result ?? "Submilli entry did not complete." });
    },
  });
  const local = ctx.modelRegistry.find(provider, "entry");
  if (!local || !await pi.setModel(local)) throw new Error("Could not start local Pi entry");

  const remove = pi.on("turn_end", async ({ message, toolResults }) => {
    if (message.role !== "assistant" || message.provider !== provider) return;
    if (phase !== "closed") {
      phase = "closed";
      pi.setActiveTools(pi.getActiveTools().filter(name => name !== entryTool));
      // Respect Pi's final permission decision and any tool_result redactions.
      const reply = toolResults.find(tool => tool.toolCallId === callId);
      if (reply && !reply.isError) {
        result = reply.content.map(block => block.type === "text" ? block.text : "").join("");
      }
      if (result === undefined) {
        pi.on("input", () => {
          pi.sendMessage({ customType: "submilli.error", content: "Resolve the interrupted entry before continuing.", display: true });
          return { action: "handled" };
        });
      }
      // Active results and failures get a local final answer. Only successful
      // trials should continue straight to the customer's model for review.
      if (message.stopReason === "toolUse" && (stage !== "trial" || result === undefined)) return;
    }
    remove();
    if (previous && await pi.setModel(previous)) {
      pi.setThinkingLevel(thinking);
      pi.unregisterProvider(provider);
    }
  });
}
