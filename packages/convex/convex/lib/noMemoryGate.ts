// The router half of the gate. http.ts makes its router through this, so every
// route in MEMORY_ROUTES, however a file registers it (http.route, cliRoute,
// a lazy group), asks accessLog.noMemoryRefusal before its own handler runs. One
// place decides; a route cannot forget to ask.
//
// Nothing here imports the app's modules (every request runs http.ts): the
// reads are one internal query, called only for a route in the table and only
// when the request names its session.
//
// Besides refusing, the gate tells the route what it needs to leave sessions
// out. `agent_read` is set in the body of a route that takes it (a request that
// names a session is an agent's, so a session without memory is not listed), and
// `no_memory` in the body of a route that is never refused but answers a session without memory
// less (the project's context). A route that starts a session under one the
// body does not name gets `caller`, the session that asks. A person's own shell sends none of these.
import type { HttpRouter } from "convex/server";
import { httpAction } from "../_generated/server";
import { internal } from "../_generated/api";
import type { MemoryVerdict } from "./noMemoryDecide";
import { MEMORY_ROUTES, callerFromHeaders, memoryRefusalBody, namedSessions, takesAgentRead, type RouteRule } from "./noMemory";

const JSON_HEADERS = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };

/** The question a request puts to the refusal query, or null when this call needs none. */
function questionFor(rule: RouteRule, body: Record<string, unknown>): { kind: "read" | "write" | "caller"; targets: string[]; listing: boolean; batch?: boolean; task_id?: string } | null {
  if ("writes" in rule) return rule.writes === "always" || body.pinned === true ? { kind: "write", targets: [], listing: false } : null;
  if (rule.reads === "withheld") return { kind: "caller", targets: [], listing: false };
  if (rule.reads === "hides") return { kind: "caller", targets: [], listing: false };
  const targets = namedSessions(rule, body);
  return { kind: "read", targets, listing: rule.reads === "listing" || (!targets.length && rule.listing === true), ...(rule.reads === "targets" && rule.batch ? { batch: true } : {}), ...(rule.reads === "targets" && rule.trigger && typeof body.task_id === "string" ? { task_id: body.task_id } : {}) };
}

/** The body without the ids of `fields` that the caller may not open (a batch rule). */
function withoutLeftOut(rule: RouteRule, body: Record<string, unknown>, leftOut: string[]): Record<string, unknown> {
  if ("writes" in rule || rule.reads !== "targets") return {};
  const out = new Set(leftOut);
  return Object.fromEntries(rule.fields.filter((f) => Array.isArray(body[f])).map((f) => [f, (body[f] as unknown[]).slice(0, rule.batch).filter((one) => !(typeof one === "string" && out.has(one.trim())))]));
}

/** Whether a list in the body is longer than the rule checks. */
function overBatch(rule: RouteRule, body: Record<string, unknown>): boolean {
  return !("writes" in rule) && rule.reads === "targets" && !!rule.batch && rule.fields.some((f) => Array.isArray(body[f]) && (body[f] as unknown[]).length > rule.batch!);
}

/** The answer, with how many ids were left out. An answer that is not a JSON object goes as it is. */
async function countLeftOut(res: Response, leftOut: number): Promise<Response> {
  if (!res.ok || !leftOut) return res;
  const answer = await res.clone().json().catch(() => null);
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return res;
  return new Response(JSON.stringify({ ...answer, left_out: leftOut }), { status: res.status, headers: res.headers });
}

type Handler = (ctx: any, request: Request) => Promise<Response>;

/** The same request with `fields` added to its JSON body. */
export function withBody(request: Request, body: Record<string, unknown>, fields: Record<string, unknown>): Request {
  // The body grows, so the length the caller sent is no longer its length.
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, { method: request.method, headers, body: JSON.stringify({ ...body, ...fields }) });
}

function gated(rule: RouteRule, inner: any) {
  // An httpAction() value wraps its function; `_handler` is the function itself (lib/lazyHttp.ts).
  const run: Handler = inner?._handler ?? inner;
  return httpAction(async (ctx, request) => {
    const caller = callerFromHeaders(request.headers);
    // A person's shell and the daemon's warmer name no session: nothing to ask, and no body to parse.
    if (!caller) return run(ctx, request);
    let body: Record<string, unknown> | null = null;
    try { body = await request.clone().json(); } catch { /* the route answers a body it cannot read */ }
    if (!body) return run(ctx, request);
    let fields: Record<string, unknown> | null = null;
    let leftOut: string[] = [];
    if (typeof body.api_token === "string") {
      const question = questionFor(rule, body);
      if (question) {
        const answer: MemoryVerdict = await ctx.runQuery(internal.accessLog.noMemoryRefusal, { api_token: body.api_token, caller, ...question });
        if (answer.error) return new Response(JSON.stringify(memoryRefusalBody(answer.error)), { status: 403, headers: JSON_HEADERS });
        if (answer.without_memory && !("writes" in rule) && (rule.reads === "withheld" || rule.reads === "hides")) fields = { no_memory: true };
        leftOut = answer.left_out ?? [];
        // The ids the route answers are the ones the gate checked: the rest of a longer list goes, whether or not something was left out.
        if (leftOut.length || overBatch(rule, body)) fields = withoutLeftOut(rule, body, leftOut);
      }
    }
    // Last, so a `caller` the body brought itself never counts.
    if (!("writes" in rule) && rule.reads === "targets" && rule.starts) fields = { ...fields, caller };
    if (!("writes" in rule) && takesAgentRead(rule)) fields = { ...fields, agent_read: true };
    return countLeftOut(await run(ctx, fields ? withBody(request, body, fields) : request), leftOut.length);
  });
}

/** `router` with its POST routes in MEMORY_ROUTES behind the gate. Returns the same router. */
export function gateMemoryRoutes<R extends HttpRouter>(router: R): R {
  const register = router.route.bind(router);
  router.route = ((spec: any) => {
    const rule = spec.method === "POST" && typeof spec.path === "string" ? MEMORY_ROUTES[spec.path] : undefined;
    register(rule ? { ...spec, handler: gated(rule, spec.handler) } : spec);
  }) as R["route"];
  return router;
}
