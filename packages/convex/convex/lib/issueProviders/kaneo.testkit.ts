// A fake Kaneo for the tests: one fetch that answers DNS-over-HTTPS for the
// guard and routes everything else to a handler, recording each call. The
// credentials are built here at runtime and look like nothing real.
import { clearDohCache } from "../guardedFetch";
import { clearKaneoCache } from "./kaneoCache";
import type { ProviderConn } from "./types";

export const BASE = "https://kaneo.example.com";
export const TOKEN = ["kaneo", "test", "key", "0042"].join("-");
export const GATEWAY_ID = ["gw", "client", "id", "1234"].join("-");
export const GATEWAY_SECRET = ["gw", "client", "secret", "5678"].join("-");
export const HEADERS = { "CF-Access-Client-Id": GATEWAY_ID, "CF-Access-Client-Secret": GATEWAY_SECRET };
export const CONN: ProviderConn = { token: TOKEN, endpoint: { base_url: BASE, headers: HEADERS } };
/** Everything a test must never see in an error, a log line or a stored message. */
export const SECRETS = [TOKEN, GATEWAY_ID, GATEWAY_SECRET, "kaneo.example.com"];

export type KaneoCall = { method: string; path: string; query: URLSearchParams; headers: Headers; body: any };
export type KaneoAnswer = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> };

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/**
 * A fetch that plays Kaneo. `host` resolves to a public address over DoH, so
 * the guard lets it through. A handler returns an answer, or undefined for a
 * 404 so a test names the routes it expects.
 */
export function fakeKaneo(handler: (call: KaneoCall) => KaneoAnswer | undefined, host = "kaneo.example.com") {
  // Every world starts cold: what a connection looked like a moment ago (kaneoCache) and what the
  // host resolved to (the guard's DoH cache) are both kept per isolate.
  clearKaneoCache();
  clearDohCache();
  const calls: KaneoCall[] = [];
  const dohQueries: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com" || url.hostname === "dns.google") {
      const name = url.searchParams.get("name")!;
      dohQueries.push(name);
      const answer = name === host && url.searchParams.get("type") === "A" ? [{ type: 1, data: "93.184.216.34", TTL: 60 }] : [];
      return json(200, { Status: 0, Answer: answer });
    }
    const call: KaneoCall = {
      method: String(init.method ?? "GET"),
      path: url.pathname,
      query: url.searchParams,
      headers: new Headers(init.headers as HeadersInit),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const answer = handler(call);
    if (!answer) return json(404, { message: "not found" });
    if (answer.text !== undefined) return new Response(answer.text, { status: answer.status ?? 200, headers: answer.headers });
    return json(answer.status ?? 200, answer.body, answer.headers);
  }) as typeof fetch;
  return { fetch: fetchImpl, calls, dohQueries };
}

/** A board page as `GET /task/tasks/{projectId}` answers it. */
export function board(tasks: any[], over: Record<string, any> = {}, pagination: Record<string, any> = {}) {
  return {
    data: {
      id: "proj_k1",
      name: "Kanban",
      slug: "KAN",
      workspaceId: "ws_1",
      columns: [
        { slug: "to-do", name: "To Do", isFinal: false, tasks: tasks.filter((t) => t.status === "to-do") },
        { slug: "in-progress", name: "In Progress", isFinal: false, tasks: tasks.filter((t) => t.status === "in-progress") },
        { slug: "done", name: "Done", isFinal: true, tasks: tasks.filter((t) => t.status === "done") },
      ],
      plannedTasks: tasks.filter((t) => t.status === "planned"),
      archivedTasks: tasks.filter((t) => t.status === "archived"),
      ...over,
    },
    pagination: { page: 1, totalPages: 1, ...pagination },
  };
}

export const COLUMNS = [
  { id: "c1", slug: "to-do", name: "To Do", position: 0, isFinal: false },
  { id: "c2", slug: "in-progress", name: "In Progress", position: 1, isFinal: false },
  { id: "c3", slug: "in-review", name: "In Review", position: 2, isFinal: false },
  { id: "c4", slug: "done", name: "Done", position: 3, isFinal: true },
];

export const task = (over: Record<string, any> = {}) => ({
  id: "task_1",
  projectId: "proj_k1",
  number: 7,
  title: "Fix the sync",
  description: "It drops events.",
  status: "to-do",
  priority: "high",
  userId: null,
  createdAt: "2026-09-01T10:00:00.000Z",
  ...over,
});
