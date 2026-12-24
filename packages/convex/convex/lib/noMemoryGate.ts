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
// less (the project's context). A person's own shell sends neither.
import type { HttpRouter } from "convex/server";
import { httpAction } from "../_generated/server";
import { internal } from "../_generated/api";
import { MEMORY_ROUTES, callerFromHeaders, memoryRefusalBody, namedSessions, takesAgentRead, type RouteRule } from "./noMemory";

const JSON_HEADERS = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };

/** The question a request puts to the refusal query, or null when this call needs none. */
function questionFor(rule: RouteRule, body: Record<string, unknown>): { kind: "read" | "write" | "caller"; targets: string[]; listing: boolean } | null {
  if ("writes" in rule) return rule.writes === "always" || body.pinned === true ? { kind: "write", targets: [], listing: false } : null;
  if (rule.reads === "withheld") return { kind: "caller", targets: [], listing: false };
  const targets = namedSessions(rule, body);
  return { kind: "read", targets, listing: rule.reads === "listing" || (!targets.length && rule.listing === true) };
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
    if (typeof body.api_token === "string") {
      const question = questionFor(rule, body);
      if (question) {
        const answer: { error: string | null; without_memory: boolean } = await ctx.runQuery(internal.accessLog.noMemoryRefusal, { api_token: body.api_token, caller, ...question });
        if (answer.error) return new Response(JSON.stringify(memoryRefusalBody(answer.error)), { status: 403, headers: JSON_HEADERS });
        if (answer.without_memory && !("writes" in rule) && rule.reads === "withheld") fields = { no_memory: true };
      }
    }
    if (!("writes" in rule) && takesAgentRead(rule)) fields = { agent_read: true };
    return run(ctx, fields ? withBody(request, body, fields) : request);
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
