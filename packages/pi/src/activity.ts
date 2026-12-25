import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { idempotencyKey, type Activity, type AgentsSession, type PendingCall, type ToolResult } from "@submilli/sdk";
import { prefix } from "./customer.ts";

export interface ActivityRecorder {
  localProvider(provider: string): void;
  callback(call: PendingCall, reply: ToolResult, elapsedMs: number): void;
}

// Never await a report from inside a callback. The operation owns the SDK's
// session queue until it has submitted that callback and finished polling.
export function recordActivity(pi: ExtensionAPI, session: AgentsSession): ActivityRecorder {
  let local: string | undefined;
  const pending: { key: string; activity: Activity; elapsedMs: number }[] = [];
  let started = performance.now();
  let cancelledBeforeTurn = false;
  pi.on("turn_start", (_event, ctx) => {
    started = performance.now();
    cancelledBeforeTurn = ctx.signal?.aborted === true;
  });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    // Pi emits an aborted assistant for a queued turn even when it never
    // requested inference. A request cancelled in flight still counts.
    if (cancelledBeforeTurn && message.stopReason === "aborted") return;
    const { input, output } = message.usage;
    const activity: Activity = message.provider === local ? { kind: "sdk_assistant" } : {
      kind: "model_request", model: message.model,
      ...(message.stopReason !== "error" && message.stopReason !== "aborted" &&
        { usage: { input_tokens: input, output_tokens: output } }),
    };
    pending.push({ key: randomUUID(), activity, elapsedMs: Math.round(performance.now() - started) });
  });
  pi.on("tool_execution_end", event => {
    if (event.parentToolCallId || event.toolName.startsWith(prefix)) return;
    pending.push({
      key: randomUUID(), elapsedMs: Math.round(event.durationMs ?? 0),
      activity: { kind: "tool", tool: event.toolName, summary: event.isError ? "Failed" : "Completed", origin: { kind: "direct" } },
    });
  });
  pi.on("turn_end", async () => {
    for (const report of pending.splice(0)) {
      try {
        await session.report(report.activity, {
          idempotencyKey: await idempotencyKey(report.key), elapsedMs: report.elapsedMs,
        });
      } catch {
        // A lost report can advance the sequence. Refresh before the next execution.
        await session.inspect().catch(() => undefined);
        pi.sendMessage({ customType: "submilli.error", content: "Could not confirm Submilli activity report.", display: true }, { triggerTurn: false });
      }
    }
  });
  return {
    localProvider(provider) { local = provider; },
    callback(call, reply, elapsedMs) {
      pending.push({
        key: "callback:" + call.executionId + ":" + call.callId, elapsedMs,
        activity: {
          kind: "tool", tool: call.tool, summary: reply.ok ? "Completed" : reply.kind,
          origin: { kind: "callback", execution_id: call.executionId, call_id: call.callId },
        },
      });
    },
  };
}
