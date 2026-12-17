import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { httpRouter } from "convex/server";
import { LAZY_ROUTE_GROUPS } from "./lib/httpLazyGroups";
import { staticClosure } from "./staticClosure.testkit";

// http.ts runs on every HTTP request, and the runtime instantiates everything
// it imports statically each time; on 2026-12-15 its 635 modules capped the
// whole backend (ct-112010, lib/lazyHttp.ts). Handlers that reach the app's
// import graph load lazily, so these tests keep the two halves of that honest.

const routeKey = (r: { path?: string; pathPrefix?: string; method: string }) =>
  `${r.method} ${r.path ?? `${r.pathPrefix}*`}`;

describe("lazy route groups", () => {
  for (const [name, group] of Object.entries(LAZY_ROUTE_GROUPS)) {
    test(`${name}: the declared routes are the ones its module registers`, async () => {
      const router = httpRouter();
      (await group.load())(router);
      const registered = router.getRoutes().map(([path, method]) => `${method} ${path}`).sort();
      expect(group.routes.map(routeKey).sort()).toEqual(registered);
    });
  }
});

// A handler module that reaches the app (users, teams, conversations: 950
// files) belongs behind lazyHttp.
test("http.ts loads few modules statically", () => {
  const files = staticClosure(join(import.meta.dir, "http.ts"));
  // 34 files when this was written; the app graph is ~950.
  expect(files.size).toBeLessThan(80);
});
