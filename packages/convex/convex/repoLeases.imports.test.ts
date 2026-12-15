import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// repoLeases:lease is asked every 5s by every waiter on one repository's row, and Convex loads a function's whole
// import graph inside its transaction. Through githubApp, githubWebhooks, changesDeploy and deployTargets* that graph
// was the ~4 MB import cycle: half a second per ask, long enough that the row's refresh writes refused thousands of
// asks an hour. The lease's helpers live in lib/repoTeam.ts so its graph stays small.
const DIR = import.meta.dir;
const HEAVY = ["githubApp.ts", "githubWebhooks.ts", "changesDeploy.ts", "deployTargets.ts", "deployTargetsState.ts", "deployTargetsCi.ts"];

function resolveLocal(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(from), spec);
  for (const p of [base, `${base}.ts`, join(base, "index.ts")]) if (p.endsWith(".ts") && existsSync(p)) return p;
  return null;
}

const transpiler = new Bun.Transpiler({ loader: "ts" });

/** Every local module a file reaches through static value imports (scanImports leaves type-only ones out: they load nothing). */
function closure(entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const { path, kind } of transpiler.scanImports(readFileSync(file, "utf8"))) {
      if (kind === "dynamic-import") continue;
      const next = resolveLocal(file, path);
      if (next) stack.push(next);
    }
  }
  return seen;
}

describe("repoLeases import graph", () => {
  test("stays out of the modules that load the import cycle", () => {
    const reached = closure(join(DIR, "repoLeases.ts"));
    const heavy = HEAVY.map((f) => join(DIR, f)).filter((f) => reached.has(f));
    expect(heavy).toEqual([]);
  });

  test("the walker sees those modules from a file that does import them", () => {
    expect(closure(join(DIR, "githubWebhooks.ts")).has(join(DIR, "githubApp.ts"))).toBe(true);
  });
});
