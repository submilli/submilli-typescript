import {
  Http, object, packageDocsBatch, seg, type RequestOptions, type SubmilliOptions,
} from "./client.ts";
import { ConflictError, isRecord, SubmilliError } from "./errors.ts";
import {
  checkKey, checkRun, completion, session, SessionQueue,
  type Backend, type EntryDecision, type ExecuteOptions, type RunOptions, type Session,
} from "./session.ts";
import { readLastRun, readPrompt, readRunState, toolDeclaration, toolResultJSON, type EntryOutcome, type ExecuteResult, type RunState, type PinnedTool } from "./types.ts";

export interface AgentsOptions extends SubmilliOptions {
  baseURL: string;
  token: string;
  space: string;
  channel: string;
}

export type Outcome = "success" | "failure" | "inconclusive" | "cancelled";

export type Activity =
  | { kind: "sdk_assistant" }
  | { kind: "model_request"; model: string; usage?: { input_tokens: number; output_tokens: number }; estimated_nano_usd?: number }
  | { kind: "tool"; tool: string; summary: string; origin: { kind: "direct" } | { kind: "callback"; execution_id: string; call_id: string } }
  | { kind: "final_answer"; text: string };

export interface ExternalState {
  sequence: number;
  executions: {
    executionId: string;
    requestId: string;
    entry: boolean;
    status: "queued" | "running" | "completed" | "cancelled" | "stuck" | "reconciliation_required";
  }[];
  pendingApprovals: string[];
  pendingCalls: { executionId: string; callId: string; reconciliationRequired: boolean }[];
  outcome?: Outcome | "expired";
}

export interface AgentsSession extends Session {
  inspect(options?: RequestOptions): Promise<ExternalState>;
  report(activity: Activity, options: ExecuteOptions & { elapsedMs: number }): Promise<number>;
  /** Resume polling an already admitted operation without starting another. */
  follow(executionId: string, options: Omit<RunOptions, "idempotencyKey">): Promise<ExecuteResult>;
  /** Invoke the selected Function with its original pinned arguments. */
  invokeEntry(options: RunOptions): Promise<ExecuteResult>;
  /** Finish the job independently of any individual program's result. */
  finish(outcome: Outcome, options: ExecuteOptions & { customerModelRequests?: number }): Promise<void>;
}

type Json = Record<string, unknown>;

function decision(view: Json): EntryDecision {
  const kind = view.entry_decision;
  if (kind === "unbound" || kind === "incompatible") return { kind };
  const suggestion = view.suggested_function;
  if (kind === "suggested" && isRecord(suggestion) && typeof suggestion.name === "string" && suggestion.name &&
      typeof suggestion.revision === "string" && suggestion.revision) {
    return { kind, name: suggestion.name, revision: suggestion.revision };
  }
  const entry = view.entry_function;
  if (kind === "selected" && isRecord(entry)) {
    const { name, revision, stage } = entry;
    if (typeof name === "string" && typeof revision === "string" && (stage === "active" || stage === "trial")) {
      return { kind, name, revision, stage };
    }
  }
  throw new SubmilliError("invalid External Channel entry decision");
}

function sequence(view: Json, minimum = 0): number {
  if (typeof view.sequence !== "number" || !Number.isSafeInteger(view.sequence) || view.sequence < minimum) {
    throw new SubmilliError("invalid External Channel sequence");
  }
  return view.sequence;
}

function isSchema(value: unknown): value is Json | boolean {
  return typeof value === "boolean" || isRecord(value);
}

function pinnedTools(tools: unknown): PinnedTool[] {
  if (!Array.isArray(tools)) throw new SubmilliError("missing External Channel tool declarations");
  const names = new Set<string>();
  return tools.map(tool => {
    if (!isRecord(tool) || typeof tool.name !== "string" || !tool.name || names.has(tool.name) ||
        !isSchema(tool.input_schema) || (tool.output_schema !== undefined && !isSchema(tool.output_schema)) ||
        (tool.contract_version !== undefined && typeof tool.contract_version !== "string")) {
      throw new SubmilliError("invalid External Channel tool declaration");
    }
    names.add(tool.name);
    return {
      name: tool.name, input_schema: tool.input_schema,
      ...(tool.output_schema !== undefined && { output_schema: tool.output_schema }),
      ...(tool.contract_version !== undefined && { contract_version: tool.contract_version }),
    };
  });
}

function validateResult(body: Json): void {
  const { result, error } = body;
  if (error !== undefined && error !== null) {
    if (!isRecord(error) || typeof error.kind !== "string" || !error.kind || typeof error.message !== "string") {
      throw new SubmilliError("invalid External Channel program error");
    }
  } else if (result !== null && typeof result !== "string") {
    throw new SubmilliError("invalid External Channel program result");
  }
}

function readEntryOutcome(value: unknown, result: ExecuteResult): EntryOutcome {
  if (isRecord(value)) {
    const { stage, disposition } = value;
    if (stage === "active" && disposition === "returned" && !result.error) return { stage, disposition };
    if (stage === "trial" && disposition === "review" && !result.error) return { stage, disposition };
    if ((stage === "active" || stage === "trial") && result.error && result.result === null) {
      const kind = result.error.kind;
      if ((disposition === "denied" && kind === "permission_denied") ||
          (disposition === "budget_exhausted" && kind === "budget_exhausted") ||
          (disposition === "escalated" && kind === "escalated") ||
          (disposition === "failed" && ["failed", "unavailable", "invalid_arguments"].includes(kind))) {
        return { stage, disposition };
      }
    }
  }
  throw new SubmilliError("invalid External Channel entry outcome");
}

function readExternalState(view: Json): ExternalState {
  const { executions, pending_calls, pending_approvals, completion } = view;
  if (!Array.isArray(executions) || !Array.isArray(pending_calls) ||
      !Array.isArray(pending_approvals) || !pending_approvals.every(id => typeof id === "string")) {
    throw new SubmilliError("invalid External Channel state");
  }
  const state: ExternalState = {
    sequence: sequence(view),
    executions: executions.map(row => {
      if (!isRecord(row) || typeof row.execution_id !== "string" || !row.execution_id ||
          typeof row.request_id !== "string" || !row.request_id || typeof row.entry !== "boolean" ||
          (row.status !== "queued" && row.status !== "running" && row.status !== "completed" &&
           row.status !== "stuck" && row.status !== "reconciliation_required" && row.status !== "cancelled")) {
        throw new SubmilliError("invalid External Channel operation");
      }
      return { executionId: row.execution_id, requestId: row.request_id, entry: row.entry, status: row.status };
    }),
    pendingApprovals: pending_approvals,
    pendingCalls: pending_calls.map(call => {
      if (!isRecord(call) || typeof call.execution_id !== "string" || typeof call.call_id !== "string" ||
          typeof call.reconciliation_required !== "boolean") throw new SubmilliError("invalid External Channel call");
      return { executionId: call.execution_id, callId: call.call_id, reconciliationRequired: call.reconciliation_required };
    }),
  };
  if (completion !== undefined) {
    if (!isRecord(completion)) throw new SubmilliError("invalid External Channel completion");
    const outcome = completion.expired === true ? "expired" : completion.outcome;
    if (outcome !== "expired" && outcome !== "success" && outcome !== "failure" &&
        outcome !== "inconclusive" && outcome !== "cancelled") throw new SubmilliError("invalid External Channel outcome");
    state.outcome = outcome;
  }
  return state;
}

function external(id: string): string {
  return `/v1/sessions/${seg(id)}/external`;
}

/** Native External Channel protocol. No Runtime URL or token defaults apply. */
export function agents({ space, channel, ...options }: AgentsOptions): Backend<AgentsSession> {
  if (!options.token?.trim()) throw new SubmilliError("Agents requires an access token");
  const http = new Http(options);
  const queue = new SessionQueue();

  async function post(path: string, body: Json, key: string, signal?: AbortSignal): Promise<Json> {
    checkKey(key);
    if (!/^[!-~]{1,255}$/.test(key)) throw new RangeError("Agents keys require 1–255 visible ASCII characters");
    return object(await http.send({
      method: "POST", path, body, headers: { "Idempotency-Key": key }, retryable: true, signal,
    }));
  }

  return {
    kind: "agents",
    async open({ deliveryId, input, inputType, prompt, variables, secrets, tools, signal }) {
      if (!input && !prompt?.trim()) throw new SubmilliError("provide a typed input or prompt");
      if (inputType !== undefined && (input || !inputType.trim())) throw new SubmilliError("invalid prompt input type");
      const path = `/v1/spaces/${seg(space)}/channels/${seg(channel)}/sessions`;
      const declarations = (tools ?? []).map(tool => ({
        ...toolDeclaration(tool), description: tool.description ?? "",
        ...(tool.contract_version !== undefined && { contract_version: tool.contract_version }),
      }));
      const payload = {
        input: input && { type: input.type, data: input.data }, input_type: inputType, prompt, variables, secrets, tools: declarations,
      };
      const pins = pinnedTools(structuredClone(declarations));
      const view = await post(path, payload, deliveryId, signal);
      return bind(view, pins);
    },
    async attach(id, opts) {
      const view = object(await http.send({ method: "GET", path: external(id), retryable: true, signal: opts?.signal }));
      if (view.session_id !== id) throw new SubmilliError("unexpected External Channel session");
      return bind(view, pinnedTools(view.tools));
    },
  };

  function bind(view: Json, pins: PinnedTool[]): AgentsSession {
    const id = typeof view.session_id === "string" ? view.session_id : "";
    if (!id) throw new SubmilliError("missing External Channel session id");
    const path = external(id);
    const entry = decision(view);
    let expected = sequence(view);
    // Reporting completion advances the sequence exactly once. An exact
    // replay must send the precondition from before that transition.
    let finishAt = isRecord(view.completion) && !view.completion.expired
      ? sequence(view.completion, 1) - 1 : undefined;

    function get(suffix: string, opts?: RequestOptions, query: [string, string][] = []) {
      return http.send({ method: "GET", path: path + suffix, query, retryable: true, signal: opts?.signal });
    }

    // SUB-1782 / SUB-1776: execution and callback envelopes carry the updated
    // session sequence alongside the common run fields. Never guess a sequence.
    function runState(body: Json, executionId?: string): RunState {
      if (body.session_id !== id || typeof body.execution_id !== "string" || !body.execution_id ||
          (executionId && body.execution_id !== executionId)) {
        throw new SubmilliError("invalid External Channel execution response");
      }
      // Approval, cancellation and reconciliation also carry a session sequence.
      expected = Math.max(expected, sequence(body));
      const state = checkRun(readRunState(body), id, executionId);
      if (state.status === "finished") {
        const result = body.status === "completed" && isRecord(body.response) ? body.response : body;
        validateResult(result);
        if (result.entry_outcome !== undefined) {
          const outcome = readEntryOutcome(result.entry_outcome, state);
          if (entry.kind !== "selected" || entry.stage !== outcome.stage) throw new SubmilliError("unexpected entry outcome");
          state.entryOutcome = outcome;
        }
      }
      return state;
    }

    async function inspect(opts?: RequestOptions): Promise<ExternalState> {
      const details = object(await get("", opts));
      if (details.session_id !== id) throw new SubmilliError("unexpected External Channel session");
      const state = readExternalState(details);
      expected = Math.max(expected, state.sequence);
      return state;
    }

    const api: Omit<Session, "run"> = {
      id, entry, pinnedTools: pins, warnings: [],
      async instructions(opts) {
        const details = object(await get("", opts));
        if (details.session_id !== id || typeof details.instructions !== "string") {
          throw new SubmilliError("invalid External Channel instructions");
        }
        const { prompt, tools } = readPrompt(object(await get("/prompt", opts)));
        return { prompt, tools, system: details.instructions };
      },
      async execute(code, opts) {
        return runState(await post(path + "/execute", { code, expected_sequence: expected }, opts.idempotencyKey, opts.signal));
      },
      async retrieve(run, opts) {
        return runState(object(await get("/runs/" + seg(run), opts)), run);
      },
      async resume(run, results, opts) {
        if (!results.length) throw new RangeError("resume needs at least one result");
        const response = await http.send({
          method: "POST", path: path + "/runs/" + seg(run) + "/resume",
          body: { results: results.map(toolResultJSON) }, retryable: true, signal: opts?.signal,
        });
        return runState(object(response), run);
      },
      async lastRun(opts) {
        const response = await get("/last-run", opts);
        if (response.status === 204) return undefined;
        const last = object(response);
        validateResult(last);
        return readLastRun(last);
      },
      async searchPackages(query = "", opts) {
        return object(await get("/packages/search", opts, [["q", query]]));
      },
      async packageDocs(names, opts) {
        return packageDocsBatch(await get("/packages/docs", opts, names.map(name => ["names[]", name])));
      },
      async builtins(opts) {
        return object(await get("/builtins", opts));
      },
      async builtinDocs(names, opts) {
        return object(await get("/builtins/docs", opts, names.map(name => ["name", name])));
      },
    };
    const complete = completion(api);
    return {
      ...session(queue, api, complete),
      inspect,
      follow: (executionId, opts) => queue.write(id, opts.signal, async () =>
        complete(await api.retrieve(executionId, opts), opts)),
      report: (activity, opts) => queue.write(id, opts.signal, async () => {
        const send = () => post(path + "/reports", {
          expected_sequence: expected, elapsed_ms: opts.elapsedMs, activity,
        }, opts.idempotencyKey, opts.signal);
        const receipt = await send().catch(async error => {
          if (!(error instanceof ConflictError && error.code === "stale_sequence")) throw error;
          await inspect(opts);
          return send();
        });
        if (receipt.event_id !== opts.idempotencyKey) throw new SubmilliError("unexpected report receipt");
        const recorded = sequence(receipt, 1);
        expected = Math.max(expected, recorded);
        return recorded;
      }),
      invokeEntry: opts => queue.write(id, opts.signal, async () => {
        if (entry.kind !== "selected") throw new SubmilliError("no entry Function selected");
        const state = runState(await post(path + "/entry", { expected_sequence: expected }, opts.idempotencyKey, opts.signal));
        const result = await complete(state, opts);
        if (!result.entryOutcome) throw new SubmilliError("missing External Channel entry outcome");
        return result;
      }),
      finish: (outcome, opts) => queue.write(id, opts.signal, async () => {
        const before = finishAt ?? expected;
        const finished = await post(path + "/finish", { expected_sequence: before, outcome, customer_model_requests: opts.customerModelRequests }, opts.idempotencyKey, opts.signal);
        expected = sequence(finished, 1);
        finishAt = before;
      }),
    };
  }
}
