import type { AgentSession, ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { idempotencyKey, type Backend, type OpenOptions, type RequestOptions, type Session } from "@submilli/sdk";
import { Type } from "typebox";
import { answer, discoverCustomerTools, matches, prefix, type CustomerTools, type Declaration } from "./customer.ts";

export { discoverCustomerTools, type CustomerTools, type Declaration } from "./customer.ts";

export interface PiTools<S extends Session> {
  /** Install in the resource loader before creating one embedded Pi session. */
  extension: ExtensionFactory;
  open(pi: AgentSession, options: Omit<OpenOptions, "tools">): Promise<S>;
  attach(pi: AgentSession, id: string, options?: RequestOptions): Promise<S>;
}

export function createSubmilliTools<S extends Session>(
  options: CustomerTools & { backend: Backend<S> },
): PiTools<S> {
  let extension: ExtensionAPI | undefined;
  let binding = false;
  async function bind(pi: AgentSession, connect: (tools: Declaration[]) => Promise<S>, opts: RequestOptions) {
    if (!extension || binding) throw new Error("Install a fresh Submilli extension for each Pi session");
    binding = true;
    let session: S | undefined;
    try {
      const tools = discoverCustomerTools(pi, options);
      session = await connect(tools);
      const descriptions = await session.instructions(opts);
      const pins = session.pinnedTools;
      const approved = pins ? tools.filter(tool => pins.some(pin => matches(pin, tool))) : tools;
      register(extension, session, approved, options, descriptions);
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
) {
  const { prompt, tools: docs } = descriptions;
  const common = { exposure: "model-only", executionMode: "sequential" } as const;
  pi.registerTool({
    ...common, name: prefix + "execute", label: "Execute TypeScript", description: prompt,
    parameters: Type.Object({ code: Type.String() }),
    reachesTools: () => tools.map(t => t.name),
    async execute(id, { code }, signal, _update, ctx) {
      const result = await session.run(code, {
        idempotencyKey: await idempotencyKey(id), signal,
        onToolCall: call => answer(call, ctx, signal, options, tools),
      });
      const { result: value, console, error, denied, discoveryWarnings } = result;
      return display({ result: value, console, error, denied, discoveryWarnings });
    },
  });
  pi.registerTool({
    ...common, name: prefix + "last_run", label: "Last run",
    description: docs.last_run ?? "Read the last program result and console.", parameters: Type.Object({}),
    async execute(_id, _args, signal) {
      const last = await session.lastRun({ signal });
      return display(last && { result: last.result, console: last.console, error: last.error });
    },
  });
  pi.registerTool({
    ...common, name: prefix + "packages__search", label: "Search packages",
    description: docs.search ?? "Search packages.", parameters: Type.Object({ query: Type.Optional(Type.String()) }),
    async execute(_id, { query }, signal) {
      return display(await session.searchPackages(query, { signal }));
    },
  });
  pi.registerTool({
    ...common, name: prefix + "builtins__list", label: "List built-ins",
    description: docs.builtins_list ?? docs.builtins ?? "List built-ins.", parameters: Type.Object({}),
    async execute(_id, _args, signal) {
      return display(await session.builtins({ signal }));
    },
  });
  for (const kind of ["packages", "builtins"] as const) {
    const description = kind === "packages" ? docs.docs : docs.builtins_docs;
    pi.registerTool({
      ...common, name: prefix + kind + "__docs", label: kind + " documentation",
      description: description ?? "Read documentation for " + kind, parameters: Type.Object({ names: Type.Array(Type.String()) }),
      async execute(_id, { names }, signal) {
        return display(kind === "packages"
          ? await session.packageDocs(names, { signal })
          : await session.builtinDocs(names, { signal }));
      },
    });
  }
}
