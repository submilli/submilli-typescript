import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { idempotencyKey, type Backend, type OpenOptions, type Session } from "@submilli/sdk";
import { Type } from "typebox";
import { startLocalTurn, findUndeliveredResult, programKey } from "./entry.ts";
import { promptGuidance } from "./prompt.ts";
import { names, toolAccess, type ToolAccess } from "./access.ts";
import { discoverCustomerTools, matches, type CustomerTools } from "./customer.ts";
import { recordActivity } from "./activity.ts";
import { observeExecution, callbacks, isAgents, InterruptedExecution, stopUntilResolved, type Dispatch } from "./operation.ts";

export type { ToolAccess } from "./access.ts";
export { discoverCustomerTools, type CustomerTools, type Declaration } from "./customer.ts";

export interface SubmilliExtension<S extends Session> {
  (pi: ExtensionAPI): void;
  /** Access the underlying SDK session after the first prompt, e.g. to finish the job. */
  getSession(): S;
}

export interface SubmilliOptions<S extends Session> extends CustomerTools,
  Partial<Omit<OpenOptions, "tools" | "prompt" | "input" | "deliveryId">> {
  backend: Backend<S>;
  /** Resume this existing session on the first prompt instead of creating a new one. */
  sessionId?: string;
  toolAccess?: ToolAccess;
  /** Include execution guidance and trusted Agents instructions in Pi's system prompt. Defaults to true. */
  systemPrompt?: boolean;
}

const bindingType = "submilli.external";

function savedSession(manager: ExtensionContext["sessionManager"]): string | undefined {
  const saved = manager.getBranch().findLast(e => e.type === "custom" && e.customType === bindingType);
  if (saved?.type !== "custom") return undefined;
  const data = saved.data;
  if (!data || typeof data !== "object" || !("piId" in data) || data.piId !== manager.getSessionId() ||
      !("sessionId" in data) || typeof data.sessionId !== "string" || !data.sessionId) {
    throw new Error("Invalid or forked Submilli session binding");
  }
  return data.sessionId;
}

/** Install once alongside the host's other Pi extensions. */
export function createSubmilliExtension<S extends Session>(
  options: SubmilliOptions<S>,
): SubmilliExtension<S> {
  const {
    backend, sessionId, variables, secrets, inputType, signal,
    toolAccess: mode = "exclusive", systemPrompt = true, ...customer
  } = options;
  if ("deliveryId" in options || "input" in options) {
    throw new Error("Pi supplies the delivery ID and first prompt. Configure inputType to try a Channel schema.");
  }
  if (sessionId !== undefined && (variables || secrets || inputType !== undefined)) {
    throw new Error("An existing session already has its task, variables and secrets");
  }
  if (customer.allowTools && customer.allowTools !== "all") customer.allowTools = [...customer.allowTools];
  const access = toolAccess(mode, customer.allowTools === "all" ? [] : customer.allowTools ?? []);
  let assigned = false;
  let session: S | undefined;
  let failure: Error | undefined;
  let guidance: ReturnType<typeof promptGuidance> | undefined;

  async function connect(pi: ExtensionAPI, ctx: ExtensionContext, prompt: string): Promise<void> {
    const manager = ctx.sessionManager;
    const piId = manager.getSessionId();
    const existing = backend.kind === "agents" ? savedSession(manager) : undefined;
    if (sessionId && existing && sessionId !== existing) throw new Error("Different Agents session on this branch");
    const attach = existing ?? sessionId;
    const first = !manager.getBranch().some(e => e.type === "message" && e.message.role === "user");
    const tools = discoverCustomerTools(pi, customer, backend.kind === "agents");
    access.restrict(tools.map(tool => tool.name));
    session = attach !== undefined
      ? await backend.attach(attach, { signal })
      : await backend.open({
          deliveryId: piId, prompt, tools, signal, ...(variables && { variables }), ...(secrets && { secrets }),
          ...(first && inputType !== undefined && { inputType }),
        });
    const agents = isAgents(session) ? session : undefined;
    const state = await agents?.inspect({ signal });
    if (state?.outcome || state?.executions.some(e => e.status === "stuck" || e.status === "reconciliation_required") ||
        state?.pendingCalls.some(call => call.reconciliationRequired)) {
      throw new Error("Cannot continue a closed or uncertain Agents session");
    }
    if (agents && !existing) pi.appendEntry(bindingType, { piId, sessionId: agents.id });
    const descriptions = await session.instructions({ signal });
    const pins = session.pinnedTools;
    const approved = pins ? tools.filter(tool => pins.some(pin => matches(pin, tool))) : tools;
    const dispatch: Dispatch = { tools: approved, customer, access, activity: agents && recordActivity(pi, agents) };
    if (session.entry.kind === "suggested" && !attach && first) {
      const name = "@functions/" + session.entry.name;
      const [doc] = await session.packageDocs([name], { signal });
      if (doc?.found && doc.name === name) {
        descriptions.prompt += "\n\nThe first prompt did not match the input schema. If appropriate, extract the arguments and use this Function through @functions.\n" + doc.text;
      }
    }
    register(pi, session, descriptions, dispatch);
    if (systemPrompt) guidance = promptGuidance(mode, approved.length > 0, descriptions.system);
    if (!agents || !state) return;
    const pending = state.executions.find(e => e.status === "running" || e.status === "queued")
      ?? (existing ? await findUndeliveredResult(manager, agents.id, state.executions) : undefined);
    if (pending || (!attach && first && session.entry.kind === "selected" && !state.executions.length)) {
      await startLocalTurn(pi, ctx, {
        ...dispatch, session: agents, pending,
        key: pending?.requestId ?? await idempotencyKey("entry:" + session.id),
      });
    }
  }

  function install(pi: ExtensionAPI): void {
    if (assigned) throw new Error("Use a fresh Submilli extension for each Pi session");
    assigned = true;
    access.install(pi);
    let owner: string | undefined;
    let binding: Promise<void> | undefined;
    // Pi has now applied every input hook and expanded templates. A consumed
    // prompt must never open a session or arm a Function for the next prompt.
    pi.on("before_agent_start", async (event, ctx) => {
      if (!binding && event.messageType !== "user") return;
      const current = ctx.sessionManager.getSessionId();
      owner ??= current;
      try {
        if (owner !== current) throw new Error("Use a fresh Submilli extension for each Pi session");
        // Share initialization even across concurrent prompts. A lost Runtime
        // open response is ambiguous, so do not silently repeat a failed open.
        if (event.messageType === "user") binding ??= connect(pi, ctx, event.prompt);
        await binding;
        guidance?.(event);
      } catch (cause) {
        // Pi continues past hook errors. Abort before the first model request.
        ctx.abort();
        const message = session ? "Could not initialize Submilli session " + session.id : "Could not open Submilli session";
        failure = new Error(message, { cause });
        pi.sendMessage({ customType: "submilli.error", content: "Submilli initialization failed.", display: true }, { triggerTurn: false });
      }
    });
  }

  return Object.assign(install, {
    getSession(): S {
      if (failure) throw failure;
      if (!session) throw new Error("Prompt Pi before accessing the Submilli session");
      return session;
    },
  });
}

function display(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value ?? null) }], details: {} };
}

function register(
  pi: ExtensionAPI, session: Session, descriptions: Awaited<ReturnType<Session["instructions"]>>,
  dispatch: Dispatch,
) {
  const { tools, access } = dispatch;
  const { prompt, tools: docs } = descriptions;
  const common = { exposure: "model-only", executionMode: "sequential" } as const;
  pi.registerTool({
    ...common, name: names.execute, label: "Execute TypeScript", description: prompt,
    parameters: Type.Object({ code: Type.String() }),
    prepareLoadout: access.prepareLoadout,
    reachesTools: () => tools.map(t => t.name),
    async execute(id, { code }, signal, _update, ctx) {
      const options = {
        idempotencyKey: await (isAgents(session) ? programKey(ctx.sessionManager, id) : idempotencyKey(id)), signal,
        onToolCall: callbacks(dispatch, id, ctx, signal),
      };
      const result = await observeExecution(pi, session, session.run(code, options), options).catch(error => {
        // A retry chosen by the model could repeat a completed effect.
        if (error instanceof InterruptedExecution) {
          stopUntilResolved(pi, error.message);
          ctx.abort();
        }
        throw error;
      });
      const { result: value, console, error, denied, discoveryWarnings } = result;
      return display({ result: value, console, error, denied, discoveryWarnings });
    },
  });
  pi.registerTool({
    ...common, name: names.lastRun, label: "Last run",
    description: docs.last_run ?? "Read the last program result and console.", parameters: Type.Object({}),
    async execute(_id, _args, signal) {
      const last = await session.lastRun({ signal });
      return display(last && { result: last.result, console: last.console, error: last.error });
    },
  });
  pi.registerTool({
    ...common, name: names.search, label: "Search packages",
    description: docs.search ?? "Search packages.", parameters: Type.Object({ query: Type.Optional(Type.String()) }),
    async execute(_id, { query }, signal) {
      return display(await session.searchPackages(query, { signal }));
    },
  });
  pi.registerTool({
    ...common, name: names.builtinsList, label: "List built-ins",
    description: docs.builtins_list ?? docs.builtins ?? "List built-ins.", parameters: Type.Object({}),
    async execute(_id, _args, signal) {
      return display(await session.builtins({ signal }));
    },
  });
  for (const kind of ["packages", "builtins"] as const) {
    const description = kind === "packages" ? docs.docs : docs.builtins_docs;
    pi.registerTool({
      ...common, name: names[kind], label: kind + " documentation",
      description: description ?? "Read documentation for " + kind, parameters: Type.Object({ names: Type.Array(Type.String()) }),
      async execute(_id, { names }, signal) {
        return display(kind === "packages"
          ? await session.packageDocs(names, { signal })
          : await session.builtinDocs(names, { signal }));
      },
    });
  }
}
