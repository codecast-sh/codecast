import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { httpRouter } from "convex/server";
import { LAZY_ROUTE_GROUPS } from "./lib/httpLazyGroups";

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

// Files http.ts loads statically: relative and @codecast/shared imports,
// type-only imports and import() excluded. A handler module that reaches the
// app (users, teams, conversations: 950 files) belongs behind lazyHttp.
const PKGS = resolve(import.meta.dir, "../..");
const STATIC_IMPORT = /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^'"]*?\sfrom\s+)?["']([^"']+)["']/g;

function resolveImport(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@codecast/shared/")) base = join(PKGS, "shared", spec.slice("@codecast/shared/".length));
  else if (spec.startsWith(".")) base = resolve(dirname(from), spec);
  else return null;
  for (const c of [`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), base]) if (existsSync(c) && /\.tsx?$/.test(c)) return c;
  return null;
}

function staticClosure(entry: string): Set<string> {
  const seen = new Set([entry]);
  const stack = [entry];
  while (stack.length) {
    const file = stack.pop()!;
    for (const m of readFileSync(file, "utf8").matchAll(STATIC_IMPORT)) {
      if (/import\s*\{\s*(?:type\s+\w+\s*(?:as\s+\w+)?\s*,?\s*)+\}/.test(m[0])) continue;
      const dep = resolveImport(file, m[1]);
      if (dep && !dep.includes("/_generated/") && !seen.has(dep)) {
        seen.add(dep);
        stack.push(dep);
      }
    }
  }
  return seen;
}

test("http.ts loads few modules statically", () => {
  const files = staticClosure(join(import.meta.dir, "http.ts"));
  // 34 files when this was written; the app graph is ~950.
  expect(files.size).toBeLessThan(80);
});
