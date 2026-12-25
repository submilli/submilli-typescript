import { isDeepStrictEqual } from "node:util";
import type { TSchema } from "typebox";
import type { ExtensionAPI, AgentToolResult, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { inlineRefs, toolResult, type JSONSchema, type PendingCall, type PinnedTool, type SessionTool, type ToolResult } from "@submilli/sdk";
import { Value } from "typebox/value";

export interface CustomerTools {
  /** All callable application tools by default. Use [] to offer none. */
  allowTools?: "all" | readonly string[];
  /** Explicit conversions for tools that return display content or private details. */
  outputMappings?: Readonly<Record<string, {
    schema: JSONSchema | TSchema;
    map(result: AgentToolResult<unknown>): unknown;
  }>>;
  contractVersions?: Readonly<Record<string, string>>;
}

export type Declaration = SessionTool;

export const prefix = "submilli__typescript__";

// ExternalToolName::is_reserved in Agents. In particular, Pi's built-in read
// must not invalidate an otherwise usable default tool catalog.
const reserved = new Set((
  "run search docs last_run package__docs package__function__docs builtins read_attachment call_function " +
  "function_source complete fail no_response __proto__ constructor prototype webhooks list read list_granted " +
  "read_granted inspect_package run_trigger read_session_transcript list_volume_files read_volume_file validate " +
  "list_spaces tags packages question propose add_learner add_dreamer delete secret connect_oauth_secret issue_token " +
  "revoke_token tokens sessions session approvals trigger_runs webhook_history revisions close_session delete_session " +
  "facts transcript external_evidence external_tools statistics activate check_function list_proposals read_proposal " +
  "list_documents read_document assess list_sessions read_transcript read_sessions subscribe join invite"
).split(" "));

/** Only Pi metadata crosses this boundary. The host retains mappings and handlers. */
export function discoverCustomerTools(
  pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools">,
  options: CustomerTools,
  external = true,
): Declaration[] {
  const allowed = options.allowTools && options.allowTools !== "all" ? new Set(options.allowTools) : undefined;
  const active = new Set(pi.getActiveTools());
  const declarations: Declaration[] = [];
  for (const { name, description, parameters, outputSchema, exposure, sourceInfo } of pi.getAllTools()) {
    // Pi exposes inactive codemode and deferred tools to ctx.executeTool.
    const callable = active.has(name) || exposure === "codemode" || exposure === "deferred";
    if ((allowed && !allowed.has(name)) || !callable || name.startsWith(prefix) ||
        exposure === "model-only" || exposure === "hidden") continue;
    // Pi's display-only built-ins can mutate files without returning structured
    // data. Keep them in Pi unless the host provides a safe result mapping.
    if (sourceInfo?.source === "builtin" && !outputSchema && !mapping(options, name)) continue;
    if (external && (reserved.has(name) || !/^[A-Za-z0-9_.-]{1,128}$/.test(name))) continue;
    declarations.push({ description, ...contract(name, parameters, outputSchema, options) });
  }
  return declarations;
}

// Compare the same JSON contract on open, attach and live dispatch. Local
// TypeBox schemas can include undefined metadata that the wire omits.
function wireSchema(schema: object): JSONSchema {
  return JSON.parse(JSON.stringify(inlineRefs({ ...schema })));
}

function contract(name: string, parameters: object, outputSchema: object | undefined, options: CustomerTools): Declaration {
  const output = mapping(options, name)?.schema ?? outputSchema;
  const versions = options.contractVersions;
  const version = versions && Object.hasOwn(versions, name) ? versions[name] : undefined;
  return {
    name, input_schema: wireSchema(parameters),
    ...(output && { output_schema: wireSchema(output) }),
    ...(typeof version === "string" && { contract_version: version }),
  };
}

// Descriptions can change. Schemas and semantic versions identify the
// contract the program and any selected Function were compiled against.
export function matches(pin: PinnedTool, live: Declaration): boolean {
  return pin.name === live.name && pin.contract_version === live.contract_version &&
    isDeepStrictEqual(pin.input_schema, live.input_schema) && isDeepStrictEqual(pin.output_schema, live.output_schema);
}

function mapping(options: CustomerTools, name: string) {
  const mappings = options.outputMappings;
  return mappings && Object.hasOwn(mappings, name) ? mappings[name] : undefined;
}

export async function answer(
  call: PendingCall, ctx: ExtensionToolContext, signal: AbortSignal | undefined,
  options: CustomerTools, tools: readonly Declaration[],
): Promise<ToolResult> {
  signal?.throwIfAborted();
  const { tool, callId, args } = call;
  const declaration = tools.find(t => t.name === tool);
  const live = ctx.tools.find(t => t.name === tool);
  if (!declaration || (options.allowTools && options.allowTools !== "all" && !options.allowTools.includes(tool)) || !live ||
      !matches(declaration, contract(tool, live.parameters, live.outputSchema, options))) {
    return toolResult.denied(callId, "Tool is unavailable for this invocation");
  }
  // Pi validates the arguments, runs permission hooks and returns the final
  // result including tool_result edits. A blocked call also resolves normally.
  const outcome = await ctx.executeTool(tool, args, signal ? { signal } : {});
  // The SDK records an answer before checking for cancellation at resume.
  // Discarding a completed local result here could replay the handler.
  if (outcome.isError) {
    if (outcome.durationMs === undefined) signal?.throwIfAborted();
    return outcome.durationMs === undefined
      ? toolResult.denied(callId, "Pi rejected the tool call")
      : toolResult.failed(callId, "Pi tool failed");
  }
  try {
    const mapper = mapping(options, tool);
    const value = mapper ? mapper.map(outcome.result) : outcome.result.structuredContent;
    if (value === undefined) return toolResult.failed(callId, "Missing structured output");
    // Check the JSON that will actually be sent, including the mapped result.
    const json: unknown = JSON.parse(JSON.stringify(value));
    if (declaration.output_schema && !Value.Check(declaration.output_schema, json)) {
      return toolResult.failed(callId, "Invalid tool output");
    }
    return toolResult.success(callId, json);
  } catch {
    return toolResult.failed(callId, "Invalid tool output");
  }
}
