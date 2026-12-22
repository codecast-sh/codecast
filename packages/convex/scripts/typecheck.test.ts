import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { castCheckVerdict, typecheck } from "./typecheck";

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

  test("a deploy with no verdict here takes a host's, and asks no host when this machine answered", async () => {
    const busy = { code: 75, stdout: JSON.stringify([{ project: "convex", error: "still queued after 181s", kind: "busy" }]) };
    const ask = async (here: { code: number; stdout: string }, there: { code: number; stdout: string }, elsewhere = true) => {
      const asked: string[] = [];
      const r = await typecheck({ elsewhere }, async (cmd) => { asked.push(cmd.slice(1).join(" ")); return cmd.includes("--elsewhere") ? there : here; });
      return { ...r, asked };
    };
    const both = ["check convex --json", "check convex --elsewhere"];
    expect(await ask(busy, { code: 0, stdout: "✓ convex: 0 errors" })).toEqual({ errors: 0, diagnostics: "", asked: both });
    expect(await ask(busy, { code: 1, stdout: "x.ts(1,1): error TS1\n" })).toEqual({ errors: 1, diagnostics: "x.ts(1,1): error TS1", asked: both });
    // No host answered, or a cast from before --elsewhere refused the option: red with this machine's reason.
    for (const none of [{ code: 75, stdout: "" }, { code: 1, stdout: "" }]) expect((await ask(busy, none)).diagnostics).toContain("busy, still queued after 181s");
    expect((await ask({ code: 0, stdout: JSON.stringify([{ project: "convex", errors: 0 }]) }, busy)).asked).toEqual(both.slice(0, 1));
    expect((await ask({ code: 1, stdout: JSON.stringify([{ project: "convex", errors: 2 }]) }, { code: 0, stdout: "" })).errors).toBe(2);
    // The dev watcher pushes what is on this disk, moving under it: it waits for a later try.
    expect(await ask(busy, { code: 0, stdout: "" }, false)).toMatchObject({ errors: 1, asked: both.slice(0, 1) });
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
