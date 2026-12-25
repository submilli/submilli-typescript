import { randomUUID } from "node:crypto";
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type TextContent, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { idempotencyKey, type AgentsSession, type ExecuteResult, type ExternalState } from "@submilli/sdk";
import { Type } from "typebox";
import { entryTool, names, resumeTool } from "./access.ts";
import { observeExecution, callbacks, InterruptedExecution, stopUntilResolved, unconfirmed, type Dispatch } from "./operation.ts";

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

type Execution = ExternalState["executions"][number];
type Manager = ExtensionContext["sessionManager"];

interface Entry extends Dispatch {
  session: AgentsSession;
  pending: Execution | undefined;
  key: string;
}

// Providers can reuse a call ID in a later assistant message.
function programRequest(assistantId: string, callId: string) {
  return idempotencyKey(JSON.stringify(["program", assistantId, callId]));
}

export function programKey(manager: Manager, callId: string): Promise<string> {
  const assistant = manager.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant");
  if (!assistant) throw new Error("Missing Pi assistant message for program");
  return programRequest(assistant.id, callId);
}

// A completed run can still be missing from Pi after a crash between the
// server commit and Pi saving the tool result. Never redispatch its command.
export async function findUndeliveredResult(manager: Manager, sessionId: string, executions: Execution[]): Promise<Execution | undefined> {
  const branch = manager.getBranch();
  const unresolved = branch.findLast(e => e.type === "custom" && e.customType === unconfirmed);
  if (unresolved?.type === "custom" && typeof unresolved.data === "string") {
    const committed = executions.find(e => e.requestId === unresolved.data && e.status === "completed");
    if (committed) return committed;
  }
  const assistant = branch.findLast(e => e.type === "message" && e.message.role === "assistant");
  if (assistant?.type !== "message" || assistant.message.role !== "assistant") return;
  for (const call of assistant.message.content) {
    if (call.type !== "toolCall") continue;
    if (branch.slice(branch.indexOf(assistant) + 1).some(e => e.type === "message" &&
        e.message.role === "toolResult" && e.message.toolCallId === call.id)) continue;
    let found: Execution | undefined;
    if (call.name === names.execute) {
      const key = await programRequest(assistant.id, call.id);
      found = executions.find(e => !e.entry && e.requestId === key);
    } else if (call.name === entryTool && assistant.message.provider === "submilli-" + call.id) {
      const key = await idempotencyKey("entry:" + sessionId);
      found = executions.find(e => e.entry && e.requestId === key);
    } else if (call.name === resumeTool && assistant.message.provider === "submilli-" + call.id) {
      const marker = branch.findLast(e => e.type === "custom" && e.customType === "submilli.resume");
      if (marker?.type === "custom") found = executions.find(e => e.executionId === marker.data);
    }
    if (found?.status === "completed") return found;
  }
}

function continuation(response: ExecuteResult, program: boolean): "answer" | "review" | "stop" {
  if (response.denied || response.error?.kind === "budget_exhausted") return "stop";
  switch (response.entryOutcome?.disposition) {
    case "returned": return "answer";
    case "review":
    case "failed":
    case "escalated": return "review";
    case "denied":
    case "budget_exhausted": return "stop";
    case undefined:
      if (program) return "review";
      throw new Error("Missing Submilli entry outcome");
  }
}

export async function startLocalTurn(pi: ExtensionAPI, ctx: ExtensionContext, entry: Entry): Promise<void> {
  const { session, tools, access, key, pending } = entry;
  const tool = pending ? resumeTool : entryTool;
  const modelId = pending ? "resume" : "entry";
  const previous = ctx.model;
  if (!previous) throw new Error("A configured Pi model is required");
  const thinking = pi.getThinkingLevel();
  const callId = randomUUID();
  const provider = "submilli-" + callId;
  let phase: "ready" | "issued" | "invoked" | "closed" = "ready";
  let result: string | undefined;
  let handoff = false;
  let interruption: string | undefined;
  if (pending) pi.appendEntry("submilli.resume", pending.executionId);
  entry.activity?.localProvider(provider);

  pi.registerTool({
    name: tool, label: pending ? "Resume Submilli execution" : "Submilli entry",
    description: pending ? "Follow an existing Submilli execution." : "Invoke the pinned Function once.",
    exposure: "model-only", parameters: Type.Object({}), executionMode: "sequential",
    reachesTools: () => tools.map(t => t.name),
    async execute(id, _args, signal, _update, context) {
      if (phase !== "issued" || id !== callId) throw new Error("No pending Submilli execution");
      phase = "invoked";
      interruption = "Could not confirm the Submilli execution.";
      const history: string[] = [];
      let incomplete = !!pending;
      const dispatch = callbacks(entry, id, context, signal);
      const options = {
        idempotencyKey: key, signal,
        async onToolCall(call: Parameters<typeof dispatch>[0]) {
          const reply = await dispatch(call);
          if (history.length < 32) history.push(call.tool + ": " + (reply.ok ? "completed" : reply.kind));
          else incomplete = true;
          return reply;
        },
      };
      const operation = pending ? session.follow(pending.executionId, options) : session.invokeEntry(options);
      const response = await observeExecution(pi, session, operation, options).catch(error => {
        if (error instanceof InterruptedExecution) interruption = error.message;
        throw error;
      });
      if (pending) pi.appendEntry(unconfirmed, null);
      const next = continuation(response, pending?.entry === false);
      interruption = undefined;
      handoff = next === "review";
      const text = next === "stop" ? "Submilli execution stopped: " + (response.error?.kind ?? "denied")
        : next === "answer" ? response.result ?? "(no return value)"
        : JSON.stringify({
          disposition: response.entryOutcome?.disposition ?? "resumed program",
          result: response.result, calls: history,
          ...(incomplete && { warning: "Call history is partial. Check for prior effects before repeating any action." }),
          ...(pending?.entry === false && { console: response.console, discoveryWarnings: response.discoveryWarnings }),
          ...(response.error && { error: { kind: response.error.kind, message: response.error.message.slice(0, 2048) } }),
        });
      return { content: [{ type: "text", text }], details: pending ? { executionId: pending.executionId } : {} };
    },
  });
  pi.registerProvider(provider, {
    api: provider, apiKey: "local", baseUrl: "http://localhost:0",
    models: [{
      id: modelId, name: pending ? "Resume Submilli execution" : "Submilli entry", input: ["text"], reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192,
    }],
    streamSimple(model) {
      if (phase === "ready") {
        phase = "issued";
        access.allowEntry(callId);
        return localResponse(model, { type: "toolCall", name: tool, id: callId, arguments: {} });
      }
      return localResponse(model, { type: "text", text: interruption ?? result ?? "Submilli execution did not complete." });
    },
  });
  const local = ctx.modelRegistry.find(provider, modelId);
  if (!local || !await pi.setModel(local)) throw new Error("Could not start the local Pi turn");

  const remove = pi.on("turn_end", async ({ message, toolResults }) => {
    if (message.role !== "assistant" || message.provider !== provider) return;
    if (phase !== "closed") {
      phase = "closed";
      pi.setActiveTools(pi.getActiveTools().filter(name => name !== tool));
      // Respect Pi's final permission decision and any tool_result redactions.
      const reply = toolResults.find(tool => tool.toolCallId === callId);
      if (reply && !reply.isError) {
        result = reply.content.map(block => block.type === "text" ? block.text : "").join("");
      }
      if (interruption || result === undefined) {
        stopUntilResolved(pi, interruption ?? "Resolve the blocked Submilli tool call before continuing.");
      }
      // Only an explicit, settled handoff can continue with the customer's model.
      if (message.stopReason === "toolUse" && (!handoff || result === undefined)) return;
    }
    // A Pi follow-up may already be queued inside this agent loop. Abort
    // after the local error answer, before restoring the customer model.
    if (interruption || result === undefined) ctx.abort();
    remove();
    // A provider removed while the Function was running cannot resume review.
    // Never reuse the local result as an answer to a later prompt.
    result = undefined;
    try {
      if (await pi.setModel(previous)) pi.setThinkingLevel(thinking);
    } finally {
      pi.unregisterProvider(provider);
      if (ctx.model?.provider === provider) {
        ctx.abort();
        const unblock = pi.on("input", (_input, current) => {
          if (current.model?.provider !== provider) {
            unblock();
            return;
          }
          pi.sendMessage({ customType: "submilli.error", content: "Restore your Pi model to continue.", display: true }, { triggerTurn: false });
          return { action: "handled" };
        });
        pi.sendMessage({ customType: "submilli.error", content: "Restore your Pi model to continue.", display: true }, { triggerTurn: false });
      }
    }
  });
}
