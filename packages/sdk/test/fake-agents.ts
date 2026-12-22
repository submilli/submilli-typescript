// Native Agents endpoint for SDK and Pi tests only. Execution envelopes are
// contract examples for SUB-1782 and SUB-1776 while those routes are in flight.
import { agents } from "../src/index.ts";
import { PROMPT, SERVER, TOKEN, type Recorded } from "./fake-server.ts";

type Json = Record<string, unknown>;

export class FakeAgents {
  readonly requests: Recorded[] = [];
  readonly programs = new Map<string, [string, Json][]>();
  readonly runs = new Map<string, Json>();
  readonly keys = new Map<string, string>();
  readonly replies: Json[] = [];
  sequence = 1;
  entry: Json = { entry_decision: "unbound" };
  repeat = false;
  lost = false;
  runningPolls = 0;
  stopped = "";
  private last?: Json;
  private receipt?: { key: string; expected: number; completion: Json };
  tools: unknown = [];

  backend() {
    return agents({ space: "acme", channel: "orders", token: TOKEN, baseURL: SERVER, fetch: this.fetch });
  }

  fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const { method, headers } = request;
    const { pathname: path, searchParams: query } = new URL(request.url);
    const body = request.body ? await request.json() as Json : {};
    this.requests.push({ method, path, query, headers, body });
    const key = headers.get("idempotency-key");
    const error = (status: number, code: string) => Response.json({ code, message: code }, { status });
    if (headers.get("authorization") !== "Bearer " + TOKEN) return error(401, "unauthorized");
    const view = { session_id: "s1", sequence: this.sequence, ...this.entry };
    if (path === "/v1/spaces/acme/channels/orders/sessions" && method === "POST" && key) {
      this.tools = body.tools;
      return Response.json(view);
    }
    const base = "/v1/sessions/s1/external";
    if (!path.startsWith(base)) return error(404, "unknown_session");
    const route = path.slice(base.length);
    const state = (run: Json) => Response.json({ ...run, sequence: this.sequence });
    if (method === "GET") {
      switch (route) {
        case "": return Response.json({
          ...view, instructions: "Trusted system text", tools: this.tools, completion: this.receipt?.completion,
        });
        case "/prompt": return Response.json(PROMPT);
        case "/packages/search": return Response.json({ results: [{ name: query.get("q") }] });
        case "/packages/docs": return Response.json({
          results: query.getAll("names[]").map(name => ({ name, text: "# jina", found: true })),
        });
        case "/builtins": return Response.json({ namespaces: ["JSON"] });
        case "/builtins/docs": return Response.json({ results: query.getAll("name").map(name => ({ name })) });
        case "/last-run": return this.last ? Response.json(this.last) : new Response(null, { status: 204 });
      }
      const run = this.runs.get(decodeURIComponent(route.slice("/runs/".length)));
      if (route.startsWith("/runs/") && run) return state(run);
    }
    if (method === "POST" && (route === "/execute" || route === "/entry") && key) {
      const code = route === "/entry" ? "entry" : String(body.code);
      if (this.keys.has(key)) {
        if (this.keys.get(key) !== code) return error(409, "idempotency_key_reused");
        return state(this.runs.get(key)!);
      }
      if (body.expected_sequence !== this.sequence) return error(409, "stale");
      this.sequence++;
      this.keys.set(key, code);
      const [call] = this.programs.get(code) ?? [];
      const ids = { session_id: "s1", execution_id: key };
      const run = call
        ? { ...ids, status: "suspended", calls: [{ tool: call[0], args: call[1], call_id: "c1" }] }
        : { ...ids, status: this.stopped || "finished", result: "ok", console: [], error: null };
      this.runs.set(key, run);
      if (!call) this.last = run;
      if (this.lost) {
        this.lost = false;
        return new Response(null, { status: 503, headers: { "retry-after": "0" } });
      }
      if (this.runningPolls > 0) {
        this.runningPolls--;
        return state({ ...ids, status: "queued" });
      }
      return state(run);
    }
    const match = /^\/runs\/([^/]+)\/resume$/.exec(route);
    if (method === "POST" && match) {
      const runId = decodeURIComponent(match[1]!);
      const run = this.runs.get(runId);
      const reply = (body.results as Json[])[0]!;
      if (!run || reply.call_id !== "c1") return error(400, "unknown_call");
      this.replies.push(reply);
      if (this.repeat) {
        this.repeat = false;
        return state(run);
      }
      const result = reply.value as Json | undefined;
      this.sequence++;
      this.last = { ...run, status: "finished", result: reply.ok ? String(result?.total) : null, error: reply.error ?? null };
      this.runs.set(runId, this.last);
      return state(this.last);
    }
    if (method === "POST" && route === "/finish" && key) {
      if (this.receipt) {
        const { expected, completion } = this.receipt;
        if (key !== this.receipt.key || expected !== body.expected_sequence || completion.outcome !== body.outcome) {
          return error(409, "conflicting_retry");
        }
        return Response.json(completion);
      }
      if (body.expected_sequence !== this.sequence) return error(409, "stale");
      const expected = this.sequence;
      const completion = { sequence: ++this.sequence, outcome: body.outcome, expired: false, finished_at_ms: 10 };
      this.receipt = { key, expected, completion };
      return Response.json(completion);
    }
    return error(404, "unknown_route");
  };
}
