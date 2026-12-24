// The router half of the gate. http.ts makes its router through this, so every
// route in MEMORY_ROUTES, however a file registers it (http.route, cliRoute,
// a lazy group), asks noMemory.refusal before its own handler runs. One place
// decides; a route cannot forget to ask.
//
// Nothing here imports the app's modules (every request runs http.ts): the
// reads are one internal query, called only for a route in the table and only
// when the request names its session.
import type { HttpRouter } from "convex/server";
import { httpAction } from "../_generated/server";
import { internal } from "../_generated/api";
// `(internal as any)`: the generated api lists modules only after codegen, which a deploy runs.
import { MEMORY_ROUTES, callerFromHeaders, memoryRefusalBody, namedSessions, type RouteRule } from "./noMemory";

const JSON_HEADERS = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };

/** The question a request puts to noMemory.refusal, or null when this call needs none. */
function questionFor(rule: RouteRule, body: Record<string, unknown> | null): { kind: "read" | "write"; targets: string[]; listing: boolean } | null {
  if ("writes" in rule) return rule.writes === "always" || body?.pinned === true ? { kind: "write", targets: [], listing: false } : null;
  const targets = namedSessions(rule, body);
  return { kind: "read", targets, listing: rule.reads === "listing" || (!targets.length && rule.listing === true) };
}

type Handler = (ctx: any, request: Request) => Promise<Response>;

function gated(path: string, rule: RouteRule, inner: any) {
  // An httpAction() value wraps its function; `_handler` is the function itself (lib/lazyHttp.ts).
  const run: Handler = inner?._handler ?? inner;
  return httpAction(async (ctx, request) => {
    const caller = callerFromHeaders(request.headers);
    if (caller) {
      let body: Record<string, unknown> | null = null;
      try { body = await request.clone().json(); } catch { /* the route answers a body it cannot read */ }
      const question = typeof body?.api_token === "string" ? questionFor(rule, body) : null;
      if (question && body) {
        const error: string | null = await ctx.runQuery((internal as any).noMemory.refusal, { api_token: String(body.api_token), caller, ...question });
        if (error) return new Response(JSON.stringify(memoryRefusalBody(error)), { status: 403, headers: JSON_HEADERS });
      }
    }
    return run(ctx, request);
  });
}

/** `router` with its POST routes in MEMORY_ROUTES behind the gate. Returns the same router. */
export function gateMemoryRoutes<R extends HttpRouter>(router: R): R {
  const register = router.route.bind(router);
  router.route = ((spec: any) => {
    const rule = spec.method === "POST" && typeof spec.path === "string" ? MEMORY_ROUTES[spec.path] : undefined;
    register(rule ? { ...spec, handler: gated(spec.path, rule, spec.handler) } : spec);
  }) as R["route"];
  return router;
}
