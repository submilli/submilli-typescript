import { completeRun, type Answers, type RequestOptions, type ToolCallHandler } from "./client.ts";
import { SubmilliError } from "./errors.ts";
import type {
  ExecuteResult, LastRun, PackageDocsEntry, PinnedTool, RunState, SessionTool, ToolResult,
} from "./types.ts";

export type EntryDecision =
  | { kind: "unbound" }
  | { kind: "suggested"; name: string; revision: string }
  | { kind: "incompatible" }
  | { kind: "selected"; name: string; revision: string; stage: "trial" | "active" };

export interface Task {
  deliveryId: string;
  input?: { type: string; data: unknown };
  /** Agents only. Ask the Channel to try the prompt against this input schema. */
  inputType?: string;
  prompt?: string;
}

export interface OpenOptions extends Task, RequestOptions {
  variables?: Record<string, string>;
  secrets?: Record<string, string>;
  tools?: readonly SessionTool[];
}

export interface ExecuteOptions extends RequestOptions {
  idempotencyKey: string;
}

export interface RunOptions extends ExecuteOptions {
  onToolCall?: ToolCallHandler;
  pollInterval?: number;
  maxPollInterval?: number;
}

export interface Instructions {
  prompt: string;
  tools: Record<string, string>;
  /** Trusted instructions for the harness, separate from the user's prompt. */
  system?: string;
}

export interface Backend<S extends Session = Session> {
  readonly kind?: "agents" | "runtime";
  open(options: OpenOptions): Promise<S>;
  attach(id: string, options?: RequestOptions): Promise<S>;
}

export interface Session {
  readonly id: string;
  readonly entry: EntryDecision;
  /** Absent when a backend cannot supply the declarations on attachment. */
  readonly pinnedTools?: readonly PinnedTool[];
  readonly warnings: readonly string[];
  instructions(options?: RequestOptions): Promise<Instructions>;
  execute(code: string, options: ExecuteOptions): Promise<RunState>;
  run(code: string, options: RunOptions): Promise<ExecuteResult>;
  retrieve(executionId: string, options?: RequestOptions): Promise<RunState>;
  resume(executionId: string, results: readonly ToolResult[], options?: RequestOptions): Promise<RunState>;
  lastRun(options?: RequestOptions): Promise<LastRun | undefined>;
  searchPackages(query?: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  packageDocs(names: readonly string[], options?: RequestOptions): Promise<PackageDocsEntry[]>;
  builtins(options?: RequestOptions): Promise<Record<string, unknown>>;
  builtinDocs(names: readonly string[], options?: RequestOptions): Promise<Record<string, unknown>>;
}

// Each backend instance orders writes across all handles for the same session.
// A run holds its place through polling and callbacks. Reads never take the lock.
export class SessionQueue {
  private readonly tails = new Map<string, Promise<void>>();

  async write<T>(id: string, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    const prior = this.tails.get(id) ?? Promise.resolve();
    let started = false;
    const result = prior.then(() => {
      started = true;
      signal?.throwIfAborted();
      return operation();
    });
    const done = () => {
      if (this.tails.get(id) === tail) this.tails.delete(id);
    };
    const tail = result.then(done, done);
    this.tails.set(id, tail);
    if (!signal) return result;
    // Reject the caller immediately while queued. Keep the cancelled slot in
    // the chain until earlier writes finish, so later writes cannot jump it.
    return new Promise<T>((resolve, reject) => {
      const cancel = () => { if (!started) reject(signal.reason); };
      signal.addEventListener("abort", cancel, { once: true });
      result.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
    });
  }
}

// Retain replies only for interrupted runs on this session handle. The server
// may show the same call after a lost response or cancellation during resume.
export function completion(api: Omit<Session, "run">): (state: RunState, options: Omit<RunOptions, "idempotencyKey">) => Promise<ExecuteResult> {
  const interrupted = new Map<string, Answers>();
  return async (state, options) => {
    const id = state.executionId;
    const replies: Answers = interrupted.get(id) ?? new Map();
    try {
      const result = await completeRun(api, state, options, replies);
      interrupted.delete(id);
      return result;
    } catch (error) {
      if (replies.size) interrupted.set(id, replies);
      throw error;
    }
  };
}

export function checkKey(key: string): void {
  if (!key?.trim()) throw new RangeError("an idempotency key is required");
}

export function session(
  queue: SessionQueue, api: Omit<Session, "run">, complete: ReturnType<typeof completion> = completion(api),
): Session {
  const { id } = api;
  function start(code: string, options: ExecuteOptions) {
    checkKey(options.idempotencyKey);
    return api.execute(code, options);
  }
  return {
    ...api,
    execute: (code, options) => queue.write(id, options.signal, () => start(code, options)),
    run: (code, options) => queue.write(id, options.signal, async () => {
      const state = await start(code, options);
      return complete(state, options);
    }),
    resume: (executionId, results, options = {}) =>
      queue.write(id, options.signal, () => api.resume(executionId, results, options)),
  };
}

export function checkRun(state: RunState, sessionId: string, executionId?: string): RunState {
  if (!state.executionId || state.sessionId !== sessionId || (executionId && state.executionId !== executionId)) {
    throw new SubmilliError("unexpected session or execution in run response");
  }
  return state;
}
