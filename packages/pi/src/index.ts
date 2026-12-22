import type { AgentSession, ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { idempotencyKey, type Backend, type OpenOptions, type RequestOptions, type Session } from "@submilli/sdk";
import { Type } from "typebox";
import { installPrompt } from "./prompt.ts";
import { names, toolAccess, type ToolAccess } from "./access.ts";
import { answer, discoverCustomerTools, matches, type CustomerTools, type Declaration } from "./customer.ts";

export type { ToolAccess } from "./access.ts";
export { discoverCustomerTools, type CustomerTools, type Declaration } from "./customer.ts";

export interface PiTools<S extends Session> {
  /** Install in the resource loader before creating one embedded Pi session. */
  extension: ExtensionFactory;
  open(pi: AgentSession, options: Omit<OpenOptions, "tools">): Promise<S>;
  attach(pi: AgentSession, id: string, options?: RequestOptions): Promise<S>;
}

export interface SubmilliOptions<S extends Session> extends CustomerTools {
  backend: Backend<S>;
  toolAccess?: ToolAccess;
  /** Include execution guidance and trusted Agents instructions in Pi's system prompt. Defaults to true. */
  systemPrompt?: boolean;
}

export function createSubmilliTools<S extends Session>(
  options: SubmilliOptions<S>,
): PiTools<S> {
  // The same allowlist governs both dispatch and visibility for the life of the session.
  const customer = { ...options, allowTools: [...options.allowTools] };
  const { toolAccess: mode = "exclusive", systemPrompt = true } = options;
  const access = toolAccess(mode, customer.allowTools);
  let extension: ExtensionAPI | undefined;
  let binding = false;
  async function bind(pi: AgentSession, connect: (tools: Declaration[]) => Promise<S>, opts: RequestOptions) {
    if (!extension || binding) throw new Error("Install a fresh Submilli extension for each Pi session");
    binding = true;
    let session: S | undefined;
    try {
      const tools = discoverCustomerTools(pi, customer);
      session = await connect(tools);
      const descriptions = await session.instructions(opts);
      const pins = session.pinnedTools;
      const approved = pins ? tools.filter(tool => pins.some(pin => matches(pin, tool))) : tools;
      register(extension, session, approved, customer, descriptions, access);
      if (systemPrompt) installPrompt(extension, mode, approved.length > 0, descriptions.system);
      return session;
    } catch (cause) {
      binding = false;
      if (!session) throw cause;
      // Opening may already have committed, especially on Runtime where
      // creating again has no idempotency guarantee.
      throw new Error(`Could not register Pi tools. Reattach to session ${session.id}`, { cause });
    }
  }
  return {
    extension(api) {
      if (extension) throw new Error("Submilli extension already installed");
      access.install(api);
      extension = api;
    },
    open: (pi, opts) => bind(pi, tools => options.backend.open({ ...opts, tools }), opts),
    attach: (pi, id, opts = {}) => bind(pi, () => options.backend.attach(id, opts), opts),
  };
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
