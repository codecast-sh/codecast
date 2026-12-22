import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { askUntilRoom, BUSY_WAIT_MS, capture, castCheckVerdict, typecheck } from "./typecheck";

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

  test("a deploy takes the verdict of `cast check --elsewhere`, and refuses with no verdict anywhere", async () => {
    const ask = async (there: { code: number; stdout: string }, here = { code: 0, stdout: JSON.stringify([{ project: "convex", errors: 0 }]) }, elsewhere = true) => {
      const asked: string[] = [];
      const r = await typecheck({ elsewhere }, async (cmd) => { asked.push(cmd.slice(1).join(" ")); return cmd.includes("--elsewhere") ? there : here; }, (ask) => ask());
      return { ...r, asked };
    };
    const [json, away] = ["check convex --json", "check convex --elsewhere"];
    expect(await ask({ code: 0, stdout: "✓ convex: 0 errors" })).toEqual({ errors: 0, diagnostics: "", asked: [away] });
    expect(await ask({ code: 1, stdout: "x.ts(1,1): error TS1\n" })).toEqual({ errors: 1, diagnostics: "x.ts(1,1): error TS1", asked: [away] });
    for (const code of [2, 70, 75, 124]) {
      const r = await ask({ code, stdout: "" });
      expect(r).toMatchObject({ errors: 1, asked: [away] });
      expect(r.diagnostics).toStartWith(`cast check convex gave no verdict (exit ${code})`);
    }
    // A cast from before --elsewhere refuses the option: this machine's own answer stands.
    expect(await ask({ code: 1, stdout: "" })).toEqual({ errors: 0, diagnostics: "", asked: [away, json] });
    // The dev watcher pushes what is on this disk, moving under it: it asks no host and waits for a later try.
    const busy = { code: 75, stdout: JSON.stringify([{ project: "convex", error: "still queued", kind: "busy" }]) };
    expect(await ask({ code: 0, stdout: "" }, busy, false)).toMatchObject({ errors: 1, asked: [json] });
  });

  test("an ask stopped at its time limit is no verdict, whatever a child it leaves prints after", async () => {
    // The shell is stopped at once; its child keeps stdout open and says the project is clean two seconds later.
    const late = ["sh", "-c", "echo building; (sleep 2; echo '✓ convex: 0 errors') & wait"];
    const started = Date.now();
    expect(await capture(late, import.meta.dir, 300)).toEqual({ code: 124, stdout: "" });
    expect(Date.now() - started).toBeLessThan(1900);
    const r = await typecheck({ elsewhere: true, askMs: 300 }, (_cmd, cwd, ms) => capture(late, cwd, ms));
    expect(r.errors).toBe(1);
    expect(r.diagnostics).toStartWith("cast check convex gave no verdict (exit 124)");
  });

  test("a deploy asks a full queue again until it has room, for a bounded time, and takes any other answer", async () => {
    const deploy = async (codes: number[]) => {
      let at = 0, asks = 0;
      const r = await typecheck({ elsewhere: true },
        async () => { at += 180_000; return { code: codes[Math.min(asks++, codes.length - 1)]!, stdout: "" }; },
        (ask) => askUntilRoom(ask, () => at, async (ms) => { at += ms; }));
      return { errors: r.errors, asks, at };
    };
    expect(await deploy([75, 75, 0])).toMatchObject({ errors: 0, asks: 3 });
    for (const code of [2, 70, 124]) expect(await deploy([code, 0])).toMatchObject({ errors: 1, asks: 1 });
    const full = await deploy([75]);
    expect(full.errors).toBe(1);
    expect(full.at).toBeLessThan(BUSY_WAIT_MS + 200_000);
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
