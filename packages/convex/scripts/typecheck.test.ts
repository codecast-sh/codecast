import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { castCheckVerdict } from "./typecheck";

describe("the convex typecheck before a push", () => {
  test("takes cast check's row for convex, and runs tsc only where cast is missing", () => {
    const rows = JSON.stringify([{ project: "web", errors: 3 }, { project: "convex", errors: 2, diagnostics: "x.ts(1,1): error" }]);
    expect(castCheckVerdict(0, rows)).toEqual({ errors: 2, diagnostics: "x.ts(1,1): error" });
    expect(castCheckVerdict(0, JSON.stringify([{ project: "convex", errors: 0 }]))).toEqual({ errors: 0, diagnostics: "" });
    // Only a machine without cast falls back to a plain tsc.
    expect(castCheckVerdict(127, rows)).toBeNull();
    // A cast with no verdict (no room, watcher died, queue full, timed out: checkOutcome.ts's exits) is red with its reason: a fresh tsc there is the
    // load that swapped offload-2.
    for (const [code, kind] of [[2, "no-room"], [70, "died"], [75, "busy"], [124, "wait-elapsed"]] as const) {
      // What `cast check convex --json` prints when it has no verdict (checkCommand.ts).
      const failed = JSON.stringify([{ project: "convex", error: "the convex typecheck is still queued after 600s", kind }], null, 2);
      const r = castCheckVerdict(code, failed);
      expect(r?.errors).toBe(1);
      expect(r?.diagnostics).toContain(`exit ${code}: ${kind}, the convex typecheck is still queued after 600s`);
    }
    expect(castCheckVerdict(70, "")?.diagnostics).toStartWith("cast check convex gave no verdict (exit 70)");
  });

  test("deploy.sh typechecks through it and never runs the Convex CLI's own fresh tsc", () => {
    // A Land's deploy.sh ran the CLI's unbudgeted whole-program tsc beside five cast check watchers and took a 31 GB
    // host out of memory for 30 minutes (2026-12-21, ct-115373).
    const script = readFileSync(join(import.meta.dir, "..", "deploy.sh"), "utf-8");
    const check = script.indexOf("bun scripts/typecheck.ts");
    const command = /^[^#\n]*npx convex deploy[^\n]*/m;
    const deploy = script.search(command);
    expect(check).toBeGreaterThan(0);
    expect(deploy).toBeGreaterThan(check);
    expect(script.match(command)![0]).toContain("--typecheck disable");
  });
});
