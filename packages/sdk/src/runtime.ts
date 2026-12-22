import { Submilli, type RequestOptions, type SubmilliOptions } from "./client.ts";
import { checkRun, session, SessionQueue, type Backend, type Session } from "./session.ts";

export interface RuntimeSession extends Session {
  delete(options?: RequestOptions): Promise<boolean>;
  rebind(secrets: Record<string, string>, options?: RequestOptions): Promise<void>;
}

/** A Blueprint supplies the execution environment. Task input stays in the harness. */
export function runtime({ blueprint, ...options }: SubmilliOptions & { blueprint: string }): Backend<RuntimeSession> {
  const { sessions, runs, blueprints } = new Submilli(options);
  const queue = new SessionQueue();

  function bind(id: string, warnings: string[]): RuntimeSession {
    const api = session(queue, {
      id, warnings, entry: { kind: "unbound" },
      instructions: (opts) => blueprints.prompt(blueprint, opts),
      execute: async (code, opts) => checkRun(await sessions.execute(id, code, opts), id),
      retrieve: async (run, opts) => checkRun(await runs.retrieve(run, opts), id, run),
      resume: async (run, results, opts) => checkRun(await runs.resume(run, results, opts), id, run),
      lastRun: (opts) => sessions.lastRun(id, opts),
      searchPackages: (query, opts) => sessions.searchPackages(id, query, opts),
      packageDocs: (names, opts) => sessions.packageDocsBatch(id, names, opts),
      builtins: (opts) => blueprints.builtins(blueprint, opts),
      builtinDocs: (names, opts) => blueprints.builtinDocs(blueprint, names, opts),
    });
    return {
      ...api,
      // Manual replies can come from a different handle. Runtime's global
      // resume route must never receive a reply before we know the owner.
      resume: (run, results, opts) => queue.write(id, opts?.signal, async () => {
        await api.retrieve(run, opts);
        return checkRun(await runs.resume(run, results, opts), id, run);
      }),
      delete: (opts) => queue.write(id, opts?.signal, () => sessions.delete(id, opts)),
      rebind: (secrets, opts) => queue.write(id, opts?.signal, () => sessions.rebind(id, secrets, opts)),
    };
  }

  return {
    async open(request) {
      const created = await sessions.create(blueprint, request);
      return bind(created.id, created.warnings);
    },
    async attach(id, opts) {
      opts?.signal?.throwIfAborted();
      // Runtime has no session read. Verify the binding through session-scoped discovery.
      await sessions.searchPackages(id, "", opts);
      return bind(id, []);
    },
  };
}
