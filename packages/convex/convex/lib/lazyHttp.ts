// Route handlers that load their module on the request that needs it.
//
// Every HTTP request runs http.ts, and the Convex runtime instantiates every
// module http.ts imports statically, all of them, on every request. Each
// module it instantiates is one lookup in the backend's module cache, which is
// a single lock shared by every function call on the deployment. With the
// handlers imported statically http.ts reached 635 bundled modules, so a
// heartbeat or a 404 paid for the OAuth, billing, recording and artifact code
// too, and on 2026-12-15 that lock capped the whole backend at about 430
// calls a second (ct-112010).
//
// So http.ts imports only what registering a route needs. A handler whose
// module reaches the app's import graph loads through `lazyHttp`, and a module
// that registers several routes itself loads through `registerLazyRoutes`.
// Dynamic import() works in actions and HTTP actions only; queries and
// mutations refuse it at call time.
import { httpRouter, type HttpRouter, type RoutableMethod } from "convex/server";
import { httpAction } from "../_generated/server";

/** The router http.ts is made through: its session-reading routes ask the no-memory gate first. */
export { gateMemoryRoutes } from "./noMemoryGate";

type Handler = (ctx: any, request: Request) => Promise<Response>;

// An httpAction() value wraps its function in a guard that warns when called
// directly; `_handler` is the function itself.
function callable(handler: any): Handler {
  return (handler?._handler ?? handler) as Handler;
}

/** A route handler that imports its module when a request reaches it. */
export function lazyHttp(load: () => Promise<unknown>) {
  return httpAction(async (ctx, request) => callable(await load())(ctx, request));
}

export type LazyRoute = { path: string; method: RoutableMethod } | { pathPrefix: string; method: RoutableMethod };

/**
 * Registers `routes` on `http`, each answered by the router `load` builds:
 * `load` imports the module that registers them and returns its register
 * function. The declared routes must be exactly the ones the register function
 * adds; lazyRoutes.test.ts compares them.
 */
export function registerLazyRoutes(
  http: HttpRouter,
  routes: readonly LazyRoute[],
  load: () => Promise<(router: HttpRouter) => void>,
): void {
  const handler = httpAction(async (ctx, request) => {
    const router = httpRouter();
    (await load())(router);
    const match = router.lookup(new URL(request.url).pathname, request.method as RoutableMethod);
    if (!match) return new Response("Not found", { status: 404 });
    return callable(match[0])(ctx, request);
  });
  for (const route of routes) http.route({ ...route, handler } as any);
}
