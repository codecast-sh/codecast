/**
 * Codecast's own change flow: its Check runs line.toml's check, `cast ws
 * check`, which runs workspace.toml's [verify] command. With none, Check
 * passed having typechecked nothing (ct-112182). These read the repository's
 * real files, so the flow's Check stays a typecheck, and its exits route as
 * LP4 says: 1 is the change's, 2 is the machine's. The command asks `cast
 * check` once more on an exit with no verdict (70, 75, 124) and ends a second
 * one as 2, so a session is never sent to fix a Check that found no error.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readVerifyCommand } from "./verify.js";
import { evalCondition } from "../workflow/condition.js";

const REPO = path.resolve(import.meta.dir, "../../../..");

const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-check-"));
afterAll(() => fs.rmSync(fakeDir, { recursive: true, force: true }));
// A `cast` that logs each call's arguments and exits with the next code from the list. Its help names --elsewhere only
// when FAKE_CAST_ELSEWHERE is set, as a cast from before ct-112974 does not, and a help call is not an ask. An ask
// writes a line to stdout and FAKE_CAST_STDERR (when set) to stderr.
fs.writeFileSync(
  path.join(fakeDir, "cast"),
  '#!/usr/bin/env bash\nif [ "$2" = "--help" ]; then [ -n "$FAKE_CAST_ELSEWHERE" ] && echo "  --elsewhere  check on a host with room"; exit 0; fi\necho "$*" >> "$FAKE_CAST_LOG"\necho "asked: $*"\n[ -n "$FAKE_CAST_STDERR" ] && echo "$FAKE_CAST_STDERR" >&2\nn=$(wc -l < "$FAKE_CAST_LOG")\nexit "$(sed -n "${n}p" "$FAKE_CAST_EXITS")"\n',
  { mode: 0o755 },
);

let run = 0;
/** Runs the [verify] command the way `cast ws check` does (bash -c, in the worktree), with `cast check` exiting `exits` in turn. */
function verify(exits: number[], opts: { elsewhere?: boolean; stderr?: string } = {}) {
  const log = path.join(fakeDir, `log-${++run}`);
  const exitsFile = path.join(fakeDir, `exits-${run}`);
  fs.writeFileSync(exitsFile, exits.join("\n") + "\n");
  const r = spawnSync("bash", ["-c", readVerifyCommand(REPO)!], {
    cwd: REPO,
    encoding: "utf-8",
    env: { ...process.env, PATH: `${fakeDir}:${process.env.PATH}`, FAKE_CAST_LOG: log, FAKE_CAST_EXITS: exitsFile, FAKE_CAST_ELSEWHERE: opts.elsewhere ? "1" : "", FAKE_CAST_STDERR: opts.stderr ?? "" },
  });
  const asks = fs.existsSync(log) ? fs.readFileSync(log, "utf-8").trim().split("\n") : [];
  return { exit: r.status, asks, stderr: r.stderr, stdout: r.stdout };
}

describe("codecast's change-flow Check", () => {
  test("line.toml's check runs the [verify] command, and that command typechecks what the change reaches", () => {
    expect(fs.readFileSync(path.join(REPO, ".codecast/line.toml"), "utf-8")).toMatch(/^check = "cast ws check"$/m);
    // A bare cast check: the programs the change reaches since its fork from origin/main.
    expect(verify([0]).asks).toEqual(["check"]);
  });

  test("its exits route as LP4 says: a type error fails the change, a machine that could not check stops as Not checked here", () => {
    const checkCast = fs.readFileSync(path.join(import.meta.dir, "../workflow/templates/check.cast"), "utf-8");
    const edge = (to: string) => new RegExp(`verify -> ${to} \\[condition="([^"]+)"\\]`).exec(checkCast)![1]!;
    const route = (exit: number) => ["passed", "failed", "unjudged"].filter((to) => evalCondition(edge(to), { outcome: exit === 0 ? "success" : "failure", "verify.exit_code": String(exit), "line.commands.check": "cast ws check" }));
    expect(route(0)).toEqual(["passed"]);
    expect(route(1)).toEqual(["failed"]);
    expect(route(2)).toEqual(["unjudged"]);
  });

  test("a verdict passes through on the first ask", () => {
    for (const code of [0, 1, 2]) {
      const r = verify([code]);
      expect({ code, exit: r.exit, asks: r.asks.length }).toEqual({ code, exit: code, asks: 1 });
    }
  });

  for (const code of [75, 124, 70]) {
    test(`exit ${code} carries no verdict: asked once more, and the second answer stands or ends as 2`, () => {
      const clean = verify([code, 0]);
      expect([clean.exit, clean.asks.length]).toEqual([0, 2]);
      expect(clean.stderr).toContain(`cast check exited ${code} with no verdict; asking once more`);

      const typeErrors = verify([code, 1]);
      expect([typeErrors.exit, typeErrors.asks.length]).toEqual([1, 2]);

      const machine = verify([code, 2]);
      expect([machine.exit, machine.asks.length]).toEqual([2, 2]);

      for (const second of [75, 124, 70]) {
        const none = verify([code, second]);
        expect({ second, exit: none.exit, asks: none.asks.length }).toEqual({ second, exit: 2, asks: 2 });
        expect(none.stderr).toContain(`cast check exited ${second} again with no verdict; exiting 2 (Not checked here)`);
      }
    });
  }

  test("any other exit passes through unasked", () => {
    const r = verify([3, 0]);
    expect([r.exit, r.asks.length]).toEqual([3, 1]);
  });

  test("a cast that can check elsewhere is asked to (ct-112974); one from before it never sees the flag", () => {
    expect(verify([0], { elsewhere: true }).asks).toEqual(["check --elsewhere"]);
    expect(verify([75, 0], { elsewhere: true }).asks).toEqual(["check --elsewhere", "check --elsewhere"]);
    // Its 2, no machine had room, passes through as the machine's stop, unasked again.
    const nowhere = verify([2], { elsewhere: true });
    expect([nowhere.exit, nowhere.asks.length]).toEqual([2, 1]);
    expect(verify([0]).asks).toEqual(["check"]);
  });

  test("a queue that stayed full everywhere is asked once more, and the stop's last line names the machines tried", () => {
    const tried = "cast: hint: no machine could check web: this one (its typecheck queue stayed full); i-a (all 2 run slots busy). Free memory on one of them";
    const r = verify([75, 75], { elsewhere: true, stderr: tried });
    expect([r.exit, r.asks.length]).toEqual([2, 2]);
    const last = r.stderr.trim().split("\n").pop();
    expect(last).toBe("flow-check: cast check exited 75 again with no verdict; exiting 2 (Not checked here): no machine could check web: this one (its typecheck queue stayed full); i-a (all 2 run slots busy). Free memory on one of them");
    // Output and exit codes still pass through as they stream.
    expect(r.stdout).toContain("asked: check --elsewhere");
    expect(verify([1], { elsewhere: true, stderr: "x" }).exit).toBe(1);
  });
});
