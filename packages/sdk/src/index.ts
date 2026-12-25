// Submilli Runtime and Agents. The original Server client remains available.
//
// ```ts
// import { Submilli } from "@submilli/sdk";
//
// const client = new Submilli();
// const session = await client.sessions.create("research", { variables: { userId: "u_ada" } });
// const result = await client.sessions.run(session.id, code, { idempotencyKey: "call-1" });
// ```

export {
  Blueprints,
  DEFAULT_BASE_URL,
  idempotencyKey,
  Runs,
  Sessions,
  Submilli,
  type RequestOptions,
  type SubmilliOptions,
  type ToolCallHandler,
} from "./client.ts";
export {
  APIConnectionError,
  APIStatusError,
  APITimeoutError,
  AuthenticationError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  IdempotencyError,
  InternalServerError,
  NotFoundError,
  RunNotSuspendedError,
  RunStateError,
  ServiceUnavailableError,
  SessionRequiresSecretsError,
  SubmilliError,
  UnknownBlueprintError,
  UnknownCallError,
  UnknownRunError,
  UnknownSessionError,
} from "./errors.ts";
export { inlineRefs } from "./schema.ts";
export {
  toolResult,
  type BlueprintPrompt,
  type CreatedSession,
  type EntryOutcome,
  type ExecuteResult,
  type JSONSchema,
  type LastRun,
  type PackageDocs,
  type PackageDocsEntry,
  type PendingCall,
  type PinnedTool,
  type RunError,
  type RunningRun,
  type RunState,
  type SuspendedRun,
  type SessionTool,
  type ToolDeclaration,
  type ToolResult,
} from "./types.ts";
export { VERSION } from "./version.ts";

export { runtime, type RuntimeSession } from "./runtime.ts";
export { agents, type Activity, type ExternalState, type AgentsOptions, type AgentsSession, type Outcome } from "./agents.ts";
export type { Backend, EntryDecision, ExecuteOptions, Instructions, OpenOptions, RunOptions, Session, Task } from "./session.ts";
