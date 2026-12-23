import { isDeepStrictEqual } from "node:util";
import type { TSchema } from "typebox";
import type { ExtensionAPI, AgentToolResult, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { inlineRefs, toolResult, type JSONSchema, type PendingCall, type PinnedTool, type SessionTool, type ToolResult } from "@submilli/sdk";
import { Value } from "typebox/value";

export interface CustomerTools {
  allowTools: readonly string[];
  /** Explicit conversions for tools that return display content or private details. */
  outputMappings?: Readonly<Record<string, {
    schema: JSONSchema | TSchema;
    map(result: AgentToolResult<unknown>): unknown;
  }>>;
  contractVersions?: Readonly<Record<string, string>>;
}

export type Declaration = SessionTool;

export const prefix = "submilli__typescript__";

/** Only Pi metadata crosses this boundary. The host retains mappings and handlers. */
export function discoverCustomerTools(
  pi: Pick<ExtensionAPI, "getAllTools" | "getActiveTools">,
  options: CustomerTools,
): Declaration[] {
  const allowed = new Set(options.allowTools);
  const active = new Set(pi.getActiveTools());
  const declarations: Declaration[] = [];
  for (const { name, description, parameters, outputSchema, exposure } of pi.getAllTools()) {
    // Pi exposes inactive codemode and deferred tools to ctx.executeTool.
    const callable = active.has(name) || exposure === "codemode" || exposure === "deferred";
    if (!allowed.has(name) || !callable || name.startsWith(prefix) ||
        exposure === "model-only" || exposure === "hidden") continue;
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
  if (!declaration || !options.allowTools.includes(tool) || !live ||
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
