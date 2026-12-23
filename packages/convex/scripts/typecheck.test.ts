import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BUSY_WAIT_MS, capture, castCheckVerdict, typecheck } from "./typecheck";

describe("the convex typecheck before a push", () => {
  test("takes cast check's row for convex, and runs a native check only where cast is missing", () => {
    const rows = JSON.stringify([{ project: "web", errors: 3 }, { project: "convex", errors: 2, diagnostics: "x.ts(1,1): error" }]);
    expect(castCheckVerdict(0, rows)).toEqual({ errors: 2, diagnostics: "x.ts(1,1): error" });
    expect(castCheckVerdict(0, JSON.stringify([{ project: "convex", errors: 0 }]))).toEqual({ errors: 0, diagnostics: "" });
    // Only a machine without cast falls back to a standalone native check.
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

  test("a host without cast uses native Bun and never falls back to JavaScript tsc", async () => {
    for (const code of [0, 1, 127, 124]) {
      const calls: string[][] = [];
      const result = await typecheck({}, async (cmd) => {
        calls.push(cmd);
        return cmd[0] === "cast" ? { code: 127, stdout: "" } : { code, stdout: code === 1 ? "source.ts(1,1): error TS2322: incompatible type" : "" };
      });
      expect(calls).toHaveLength(2);
      expect(calls[1]!.slice(0, 9)).toEqual(["bun", "check", "--no-script", "--no-pretty", "--all", "--threads", "4", "--incremental", "-p"]);
      expect(calls[1]!.at(-1)).toEndWith("/convex/tsconfig.json");
      expect(result.errors).toBe(code === 0 ? 0 : 1);
      if (code !== 0) expect(result.diagnostics).not.toBe("");
      if (code === 1) expect(result.diagnostics).toContain("TS2322");
      if (code === 124) expect(result.diagnostics).toContain("did not finish");
      if (code === 127) expect(result.diagnostics).toContain("Bun 1.5.0 or newer");
    }
  });

  test("a deploy takes the verdict of `cast check --elsewhere`, and refuses with no verdict anywhere", async () => {
    const ask = async (there: { code: number; stdout: string }, here = { code: 0, stdout: JSON.stringify([{ project: "convex", errors: 0 }]) }, elsewhere = true) => {
      const asked: string[] = [];
      const r = await typecheck({ elsewhere }, async (cmd) => { asked.push(cmd.slice(1).join(" ")); return cmd.includes("--elsewhere") ? there : here; });
      return { ...r, asked };
    };
    const [json, away] = ["check convex --json", "check convex --elsewhere"];
    expect(await ask({ code: 0, stdout: "✓ convex: 0 errors" })).toEqual({ errors: 0, diagnostics: "", asked: [away] });
    expect(await ask({ code: 1, stdout: "x.ts(1,1): error TS1\n" })).toEqual({ errors: 1, diagnostics: "x.ts(1,1): error TS1", asked: [away] });
    for (const code of [2, 70, 124]) {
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
    // Each ask takes three minutes, as cast's wait in a full queue does. The first is --elsewhere, which exits 75 with no
    // reason a script can read; the rest are what `cast check convex --json` prints.
    const deploy = async (...here: Array<{ code: number; row: object }>) => {
      let at = 0;
      const asked: string[] = [];
      const r = await typecheck({ elsewhere: true }, async (cmd) => {
        at += 180_000;
        asked.push(cmd.at(-1)!);
        if (cmd.includes("--elsewhere")) return { code: 75, stdout: "" };
        const a = here[Math.min(asked.length - 2, here.length - 1)]!;
        return { code: a.code, stdout: JSON.stringify([{ project: "convex", ...a.row }]) };
      }, { now: () => at, sleep: async (ms) => { at += ms; } });
      return { ...r, asked, at };
    };
    const none = (code: number, kind: string) => ({ code, row: { error: `why: ${kind}`, kind } });
    const busy = none(75, "busy"), clean = { code: 0, row: { errors: 0 } };
    expect(await deploy(busy, busy, clean)).toMatchObject({ errors: 0, asked: ["--elsewhere", "--json", "--json", "--json"] });
    const full = await deploy(busy);
    expect(full.errors).toBe(1);
    expect(full.diagnostics).toContain("busy");
    expect(full.at).toBeGreaterThan(BUSY_WAIT_MS);
    expect(full.at).toBeLessThan(BUSY_WAIT_MS + 2 * 200_000);
    // The same exit with any other reason is not asked again: it would come back the same, or rebuild the program each time.
    for (const other of [none(75, "stale"), none(75, "locked"), none(2, "no-room"), none(70, "died"), none(124, "wait-elapsed")]) {
      const r = await deploy(other, clean);
      expect(r).toMatchObject({ errors: 1, asked: ["--elsewhere", "--json"] });
      expect(r.diagnostics).toContain((other.row as { kind: string }).kind);
    }
    // Errors that only name what exists on disk exit 75 too, and their row is an ordinary one with its errors.
    const phantom = { code: 75, row: { errors: 1, diagnostics: "x.ts(1,1): error TS2305", phantom: 1 } };
    expect(await deploy(phantom, clean)).toMatchObject({ errors: 1, diagnostics: "x.ts(1,1): error TS2305", asked: ["--elsewhere", "--json"] });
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
