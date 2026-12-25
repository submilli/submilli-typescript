import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { RunStateError, type AgentsSession, type ExecuteResult, type RunOptions, type Session } from "@submilli/sdk";
import { answer, type CustomerTools, type Declaration } from "./customer.ts";
import type { ActivityRecorder } from "./activity.ts";
import type { toolAccess } from "./access.ts";

export function isAgents(session: Session): session is AgentsSession {
  return "invokeEntry" in session && "inspect" in session && "report" in session;
}

export interface Dispatch {
  tools: Declaration[];
  customer: CustomerTools;
  access: ReturnType<typeof toolAccess>;
  activity: ActivityRecorder | undefined;
}

export function callbacks(dispatch: Dispatch, parent: string, ctx: ExtensionToolContext,
  signal: AbortSignal | undefined): NonNullable<RunOptions["onToolCall"]> {
  return async call => {
    const started = performance.now();
    const result = await dispatch.access.dispatch(parent, call.tool,
      () => answer(call, ctx, signal, dispatch.customer, dispatch.tools));
    dispatch.activity?.callback(call, result, Math.round(performance.now() - started));
    return result;
  };
}

export const unconfirmed = "submilli.unconfirmed";

// A transport failure can leave Pi with an error message for an execution
// that actually committed. Keep just its request ID for the next attachment.
export async function observeExecution(pi: ExtensionAPI, session: Session, operation: Promise<ExecuteResult>,
  options: RunOptions): Promise<ExecuteResult> {
  try {
    return await awaitApproval(session, operation, options);
  } catch (error) {
    if (!isAgents(session)) throw error;
    if (error instanceof RunStateError) {
      if (error.status === "cancelled") throw new InterruptedExecution("Submilli execution was cancelled.");
      if (error.status === "stuck" || error.status === "reconciliation_required") {
        throw new InterruptedExecution("Submilli execution requires reconciliation. Check prior effects before continuing.");
      }
    }
    // Even a 4xx can come from polling or answering an already admitted run.
    // On reconnect, only a matching Agents receipt permits recovery.
    pi.appendEntry(unconfirmed, options.idempotencyKey);
    throw new InterruptedExecution("Could not confirm the Submilli execution. Reopen the session to check its status.", { cause: error });
  }
}

export class InterruptedExecution extends Error {}

// Aborting the current turn alone would let the next prompt repeat an effect.
export function stopUntilResolved(pi: ExtensionAPI, content: string): void {
  pi.on("input", () => {
    pi.sendMessage({ customType: "submilli.error", content, display: true }, { triggerTurn: false });
    return { action: "handled" };
  });
  pi.on("before_agent_start", (_event, ctx) => ctx.abort());
}

/** Approval belongs to Agents. Only poll the admitted run while it waits. */
async function awaitApproval(session: Session, operation: Promise<ExecuteResult>,
  options: RunOptions): Promise<ExecuteResult> {
  for (;;) {
    try {
      return await operation;
    } catch (error) {
      if (!isAgents(session) || !(error instanceof RunStateError) || error.status !== "approval_required") throw error;
      await delay(1000, undefined, { signal: options.signal });
      operation = session.follow(error.executionId, options);
    }
  }
}
