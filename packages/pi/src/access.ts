import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionAPI, ToolLoadout, ToolLoadoutChanges } from "@earendil-works/pi-coding-agent";
import { prefix } from "./customer.ts";

export type ToolAccess = "shared" | "exclusive" | "strict";

export const names: Record<"execute" | "lastRun" | "search" | "builtinsList" | "packages" | "builtins", string> = {
  execute: prefix + "execute",
  lastRun: prefix + "last_run",
  search: prefix + "packages__search",
  builtinsList: prefix + "builtins__list",
  packages: prefix + "packages__docs",
  builtins: prefix + "builtins__docs",
};

export const entryTool: string = prefix + "entry";
export const resumeTool: string = prefix + "resume";
const sdkTools = new Set(Object.values(names));

interface AccessPolicy {
  install(pi: ExtensionAPI): void;
  allowEntry(id: string): void;
  restrict(names: readonly string[]): void;
  prepareLoadout(loadout: ToolLoadout): ToolLoadoutChanges;
  dispatch<T>(parent: string, name: string, invoke: () => Promise<T>): Promise<T>;
}

/** One policy per Pi session. Hiding a declaration alone leaves it executable. */
export function toolAccess(mode: ToolAccess, allowTools: readonly string[]): AccessPolicy {
  if (mode !== "shared" && mode !== "exclusive" && mode !== "strict") {
    throw new RangeError("Unknown Submilli toolAccess mode");
  }

  let entryId: string | undefined;
  const restrictedNames = new Set(allowTools);
  const callback = new AsyncLocalStorage<{ parent: string; name: string; used: boolean }>();

  function restricted(name: string) {
    if (mode === "shared" || sdkTools.has(name)) return false;
    return mode === "strict" || restrictedNames.has(name);
  }

  return {
    restrict(names) {
      for (const name of names) restrictedNames.add(name);
    },
    allowEntry(id: string) {
      entryId = id;
    },
    install(pi: ExtensionAPI) {
      if (mode === "shared") return;
      pi.on("tool_call", event => {
        if ((event.toolName === entryTool || event.toolName === resumeTool) && event.toolCallId === entryId && !event.parentToolCallId) {
          entryId = undefined;
          return;
        }
        if (!restricted(event.toolName)) return;
        // A parent ID alone would also admit a different orchestrator. Limit
        // the exception to one matching nested call from this SDK invocation.
        const permit = callback.getStore();
        if (permit && !permit.used && permit.parent === event.parentToolCallId && permit.name === event.toolName) {
          permit.used = true;
          return;
        }
        return { block: true, reason: "Direct access disabled. Use the Submilli execution tool." };
      });
    },
    prepareLoadout({ declared }: ToolLoadout) {
      return { hiddenDeclarations: declared.map(tool => tool.name).filter(restricted) };
    },
    dispatch<T>(parent: string, name: string, invoke: () => Promise<T>) {
      return callback.run({ parent, name, used: false }, invoke);
    },
  };
}
