import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { idempotencyKey, type Backend, type OpenOptions, type Session } from "@submilli/sdk";
import { Type } from "typebox";
import { selectEntry } from "./entry.ts";
import { installPrompt } from "./prompt.ts";
import { names, toolAccess, type ToolAccess } from "./access.ts";
import { answer, discoverCustomerTools, matches, type CustomerTools, type Declaration } from "./customer.ts";

export type { ToolAccess } from "./access.ts";
export { discoverCustomerTools, type CustomerTools, type Declaration } from "./customer.ts";

export interface SubmilliExtension<S extends Session> {
  (pi: ExtensionAPI): void;
  /** Access the underlying SDK session after the first prompt, e.g. to finish the job. */
  getSession(): S;
}

export interface SubmilliOptions<S extends Session> extends CustomerTools,
  Partial<Omit<OpenOptions, "tools" | "prompt">> {
  backend: Backend<S>;
  /** Resume this existing session on the first prompt instead of creating a new one. */
  sessionId?: string;
  toolAccess?: ToolAccess;
  /** Include execution guidance and trusted Agents instructions in Pi's system prompt. Defaults to true. */
  systemPrompt?: boolean;
}

/** Install once alongside the host's other Pi extensions. */
export function createSubmilliExtension<S extends Session>(
  options: SubmilliOptions<S>,
): SubmilliExtension<S> {
  const {
    backend, sessionId, deliveryId, variables, secrets, input, signal,
    toolAccess: mode = "exclusive", systemPrompt = true, ...customer
  } = options;
  if (sessionId !== undefined && (deliveryId !== undefined || variables || secrets || input)) {
    throw new Error("An existing session already has its task, variables and secrets");
  }
  customer.allowTools = [...customer.allowTools];
  const access = toolAccess(mode, customer.allowTools);
  let assigned = false;
  let session: S | undefined;
  let failure: Error | undefined;

  async function connect(pi: ExtensionAPI, ctx: ExtensionContext, prompt: string): Promise<void> {
    const tools = discoverCustomerTools(pi, customer);
    session = sessionId !== undefined
      ? await backend.attach(sessionId, { signal })
      : await backend.open({
          deliveryId: deliveryId ?? await idempotencyKey(ctx.sessionManager.getSessionId()),
          prompt, tools, signal, ...(variables && { variables }), ...(secrets && { secrets }), ...(input && { input }),
        });
    const descriptions = await session.instructions({ signal });
    const pins = session.pinnedTools;
    const approved = pins ? tools.filter(tool => pins.some(pin => matches(pin, tool))) : tools;
    register(pi, session, approved, customer, descriptions, access);
    if (systemPrompt) installPrompt(pi, mode, approved.length > 0, descriptions.system);
    if (session.entry.kind === "selected" && sessionId === undefined) {
      if (!("invokeEntry" in session) || typeof session.invokeEntry !== "function") {
        throw new Error("Backend cannot invoke a selected entry");
      }
      await selectEntry(pi, ctx, {
        stage: session.entry.stage, tools: approved, customer, access,
        key: await idempotencyKey("entry:" + session.id), invoke: session.invokeEntry.bind(session),
      });
    }
  }

  function install(pi: ExtensionAPI): void {
    if (assigned) throw new Error("Use a fresh Submilli extension for each Pi session");
    assigned = true;
    access.install(pi);
    let owner: string | undefined;
    let binding: Promise<void> | undefined;
    pi.on("input", async ({ text }, ctx) => {
      const current = ctx.sessionManager.getSessionId();
      owner ??= current;
      try {
        if (owner !== current) throw new Error("Use a fresh Submilli extension for each Pi session");
        // Share initialization even across concurrent prompts. A lost Runtime
        // open response is ambiguous, so do not silently repeat a failed open.
        binding ??= connect(pi, ctx, text);
        await binding;
      } catch (cause) {
        // Pi continues past thrown input hook errors. Explicitly consume the
        // prompt and keep sensitive backend diagnostics out of the transcript.
        const message = session ? "Could not initialize Submilli session " + session.id : "Could not open Submilli session";
        failure = new Error(message, { cause });
        pi.sendMessage({ customType: "submilli.error", content: "Submilli initialization failed.", display: true });
        return { action: "handled" };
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
  pi: ExtensionAPI, session: Session, tools: Declaration[], options: CustomerTools,
  descriptions: Awaited<ReturnType<Session["instructions"]>>,
  access: ReturnType<typeof toolAccess>,
) {
  const { prompt, tools: docs } = descriptions;
  const common = { exposure: "model-only", executionMode: "sequential" } as const;
  pi.registerTool({
    ...common, name: names.execute, label: "Execute TypeScript", description: prompt,
    parameters: Type.Object({ code: Type.String() }),
    prepareLoadout: access.prepareLoadout,
    reachesTools: () => tools.map(t => t.name),
    async execute(id, { code }, signal, _update, ctx) {
      const result = await session.run(code, {
        idempotencyKey: await idempotencyKey(id), signal,
        onToolCall: call => access.dispatch(id, call.tool, () => answer(call, ctx, signal, options, tools)),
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
