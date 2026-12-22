// A fake Jira Cloud for the tests: one fetch that answers DNS-over-HTTPS for the
// guard and routes everything else to a handler, recording each call. The
// credentials are built here at runtime and look like nothing real.
import { clearDohCache } from "../guardedFetch";
import type { ProviderConn } from "./types";

export const BASE = "https://acme.atlassian.net";
export const SITE = "acme.atlassian.net";
/** An id as codecast stores it for the connected site. */
export const sid = (id: string, site = SITE) => `${site}:${id}`;
export const EMAIL = "ana@acme.dev";
export const TOKEN = ["jira", "test", "token", "0042"].join("-");
export const GATEWAY_ID = ["gw", "client", "id", "1234"].join("-");
export const GATEWAY_SECRET = ["gw", "client", "secret", "5678"].join("-");
export const HEADERS = { "CF-Access-Client-Id": GATEWAY_ID, "CF-Access-Client-Secret": GATEWAY_SECRET };
export const CONN: ProviderConn = { token: TOKEN, user: EMAIL, endpoint: { base_url: BASE, headers: HEADERS } };
/** The pair as it goes on the wire. */
export const BASIC = `Basic ${btoa(`${EMAIL}:${TOKEN}`)}`;
/** Everything a test must never see in an error, a log line or a stored message. */
export const SECRETS = [TOKEN, btoa(`${EMAIL}:${TOKEN}`), GATEWAY_ID, GATEWAY_SECRET, "acme.atlassian.net"];

export type JiraCall = { host: string; method: string; path: string; query: URLSearchParams; headers: Headers; body: any };
export type JiraAnswer = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> };

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/**
 * A fetch that plays Jira. `host` (one site, or several) resolves to a public address over DoH, so the
 * guard lets it through. A handler returns an answer, or undefined for a 404 so
 * a test names the routes it expects.
 */
export function fakeJira(handler: (call: JiraCall) => JiraAnswer | undefined, host: string | string[] = "acme.atlassian.net") {
  const hosts = Array.isArray(host) ? host : [host];
  clearDohCache();
  const calls: JiraCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.hostname === "cloudflare-dns.com" || url.hostname === "dns.google") {
      const name = url.searchParams.get("name")!;
      const answer = hosts.includes(name) && url.searchParams.get("type") === "A" ? [{ type: 1, data: "93.184.216.34", TTL: 60 }] : [];
      return json(200, { Status: 0, Answer: answer });
    }
    const call: JiraCall = {
      host: url.host,
      method: String(init.method ?? "GET"),
      path: url.pathname,
      query: url.searchParams,
      headers: new Headers(init.headers as HeadersInit),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const answer = honoringFields(call, handler(call));
    if (!answer) return json(404, { errorMessages: ["Issue does not exist or you do not have permission to see it."], errors: {} });
    if (answer.text !== undefined) return new Response(answer.text, { status: answer.status ?? 200, headers: answer.headers });
    if (answer.status === 204) return new Response(null, { status: 204, headers: answer.headers });
    return json(answer.status ?? 200, answer.body, answer.headers);
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

/**
 * Real Jira answers an issue with the fields that were asked for (`fields=` on a read, `fields` in a search body) and no others, so an
 * answer here is cut the same way: a test that has the code read a field it never asked for would pass on a fake and fail on Jira.
 * `*all` and `*navigable` ask for everything the issue holds.
 */
function honoringFields(call: JiraCall, answer: JiraAnswer | undefined): JiraAnswer | undefined {
  const body: any = answer?.body;
  if (!body || typeof body !== "object") return answer;
  const asked: string[] | undefined = call.method === "GET" ? call.query.get("fields")?.split(",") : Array.isArray(call.body?.fields) ? call.body.fields : undefined;
  if (!asked || asked.some((f) => f.startsWith("*"))) return answer;
  const cut = (issue: any) => (issue?.fields && typeof issue.fields === "object" ? { ...issue, fields: Object.fromEntries(Object.entries(issue.fields).filter(([f]) => asked.includes(f))) } : issue);
  return { ...answer, body: Array.isArray(body.issues) ? { ...body, issues: body.issues.map(cut) } : cut(body) };
}

/** A handler that also answers `GET /myself` as a token that works, so a pull starts. */
export const alive = (handler: (call: JiraCall) => JiraAnswer | undefined) => (call: JiraCall): JiraAnswer | undefined =>
  call.method === "GET" && call.path === "/rest/api/3/myself" ? { body: { accountId: "acc-me", displayName: "Ana" } } : handler(call);

export const adf = (...text: string[]) => ({ version: 1, type: "doc", content: text.map((t) => ({ type: "paragraph", content: [{ type: "text", text: t }] })) });

/** An issue as `GET /issue/{id}` and a search answer it, on `site` (a host) when it is not the connected one. */
export const issue = (over: Record<string, any> = {}, fields: Record<string, any> = {}, site = SITE) => ({
  id: "10001",
  key: "ENG-7",
  self: `https://${site}/rest/api/3/issue/10001`,
  fields: {
    summary: "Fix the sync",
    description: adf("It drops events."),
    status: { id: "1", name: "To Do", statusCategory: { key: "new", name: "To Do" } },
    resolution: null,
    assignee: null,
    labels: [],
    updated: "2026-12-01T10:00:00.000+0000",
    created: "2026-11-01T10:00:00.000+0000",
    project: { id: "10000", key: "ENG", name: "Engineering" },
    comment: { comments: [], total: 0, startAt: 0, maxResults: 100 },
    ...fields,
  },
  ...over,
});

export const transition = (id: string, name: string, to: string, category: string, extra: Record<string, any> = {}) => ({
  id,
  name,
  isAvailable: true,
  hasScreen: false,
  to: { id: `s-${id}`, name: to, statusCategory: { key: category } },
  ...extra,
});
