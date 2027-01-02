import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runShell } from "../land/shipCheckout.js";
import { pollUntil } from "../test-helpers/pollUntil";
import { BRANCH, PR_URL, T, setup } from "./mergeStation.testkit";
import { noteLanded } from "./mergeScratch";
import { stopOnSignal } from "./mergeStation";

// The Merge station's before-merge deploy steps: from a tree that holds main,
// another round when main moves under them, what a failure says is deployed,
// a step run again from the landed commit, the deploy recorded at it, the
// repository's merge lock, and the real scratch worktree.

describe("cast flow merge: before-merge steps", () => {
  test("a step runs from the rebased tree holding main, and its target is recorded deployed at the landed sha", async () => {
    const s = setup();
    try {
      s.profile(`git merge-base --is-ancestor origin/main HEAD && git rev-parse HEAD > ${join(s.root, "deployed")}`);
      const head = s.branch("api/route.ts", "export {}\n");
      const moved = s.advanceMain("web/page.ts", "page\n");
      s.ci(head);
      const r = await s.run();
      expect(r.code).toBe(0);
      const deployed = readFileSync(join(s.root, "deployed"), "utf-8").trim();
      expect(s.git(s.work, "merge-base", "--is-ancestor", moved, deployed)).toBe("");
      const pass = s.posts.find((p) => p.path === "/cli/deploys/ship-pass")!.body;
      expect(pass).toMatchObject({ repository: "o/r", ok: true, pushed: r.line, pr_url: PR_URL, deploys: [{ name: "convex", stage: "before_push", ok: true, target: "backend" }] });
    } finally { s.done(); }
  }, T);

  test("a failing step refuses (exit 2) naming the step and its output, and merges nothing", async () => {
    const s = setup();
    try {
      s.profile("echo bundling; echo 'typecheck failed' >&2; exit 4");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      const r = await s.run();
      // stdout and stderr reach the station on two pipes, so the two lines may arrive in either order.
      expect(r.code).toBe(2);
      expect(r.line).toStartWith("before-merge step convex failed (exit 4): ");
      expect(r.line.slice(r.line.indexOf(": ") + 2).split(" | ").sort()).toEqual(["bundling", "typecheck failed"]);
      expect(s.merged()).toBe(false);
    } finally { s.done(); }
  }, T);

  test("main moving while a step runs makes it refuse (deploy.sh: BEHIND): another round on the new main, then the merge", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      const from: string[] = [];
      const r = await s.run({
        runStep: async (_cmd, cwd) => {
          from.push(s.git(cwd, "rev-parse", "HEAD"));
          if (from.length > 1) return { code: 0, output: "" };
          s.advanceMain("web/page.ts", "page\n");
          return { code: 1, output: "REFUSING to deploy: this tree is BEHIND origin/main." };
        },
      });
      expect(r.code).toBe(0);
      expect(from).toHaveLength(2);
      expect(s.logged.some((l) => l.includes("moved while convex ran") && l.includes("BEHIND"))).toBe(true);
    } finally { s.done(); }
  }, T);

  test("a step a signal killed runs once more under the same lease; killed twice, nothing merges", async () => {
    // Real processes: the step itself killed, and one it waits on (the shell then exits 143).
    for (const [kill, kills] of [["kill -TERM $$", 1], ["kill -KILL $$", 1], ["sh -c 'kill -TERM $$'; exit $?", 1], ["kill -TERM $$", 2]] as const) {
      const s = setup();
      try {
        const ran = join(s.root, "ran");
        s.profile(`echo x >> ${ran}; [ $(wc -l < ${ran}) -gt ${kills} ] || { ${kill}; }`);
        const head = s.branch("api/route.ts", "export {}\n");
        s.ci(head);
        const r = await s.run();
        expect(readFileSync(ran, "utf-8").trim().split("\n")).toHaveLength(2);
        expect(r.code, r.line).toBe(kills === 1 ? 0 : 2);
        expect(s.merged()).toBe(kills === 1);
        if (kills === 2) expect(r.line).toStartWith("before-merge step convex failed (exit 143): ");
      } finally { s.done(); }
    }
  }, T);

  test("what a killed step left running ends before it runs again; while it does not, nothing merges and the turn is not handed on", async () => {
    for (const [lasts, drainMs] of [["1", undefined], ["30", 300]] as const) {
      const s = setup();
      try {
        const ran = join(s.root, "ran"), child = join(s.root, "child"), seen = join(s.root, "seen");
        // The child's output is redirected, so the step's shell closes without it.
        s.profile(`echo x >> ${ran}; if [ -f ${child} ]; then kill -0 $(cat ${child}) 2>/dev/null && echo alive > ${seen}; exit 0; fi; sleep ${lasts} >/dev/null 2>&1 & echo $! > ${child}; kill -KILL $$`);
        const head = s.branch("api/route.ts", "export {}\n");
        s.ci(head);
        const ops: string[] = [];
        s.answers["/cli/repo-lease"] = (body) => { ops.push(body.op); return body.op === "release" ? { released: true } : { held: true, expires_at: Date.now() + 600_000 }; };
        const r = await s.run({ drainMs });
        const pid = Number(readFileSync(child, "utf-8"));
        if (drainMs) process.kill(pid, "SIGKILL");
        expect(existsSync(seen)).toBe(false);
        expect(r.code, r.line).toBe(drainMs ? 2 : 0);
        expect(s.merged()).toBe(!drainMs);
        expect(readFileSync(ran, "utf-8").trim().split("\n")).toHaveLength(drainMs ? 1 : 2);
        expect(ops.includes("release")).toBe(!drainMs);
        if (drainMs) expect(r.line).toContain("what it started still runs");
      } finally { s.done(); }
    }
  }, T);

  test("a killed step runs again from the tested commit, never from what it half wrote, also onto a main that moved", async () => {
    for (const moves of [false, true]) {
      const s = setup();
      try {
        const sent = join(s.root, "sent");
        s.profile("deploy");
        const head = s.branch("api/route.ts", "export {}\n");
        s.ci(head);
        const dirs: string[] = [];
        const r = await s.run({ runStep: async (_cmd, cwd, log, env, onChild) => {
          dirs.push(cwd);
          if (dirs.length === 1) {
            if (moves) s.advanceMain("api/other.ts", "export {}\n");
            return runShell("echo partial > api/route.ts; echo partial > api/stray.ts; kill -TERM $$", cwd, log, env, onChild);
          }
          return runShell(`cat api/*.ts > ${sent}; git status --porcelain >> ${sent}`, cwd, log, env, onChild);
        } });
        expect(r.code, r.line).toBe(0);
        expect(readFileSync(sent, "utf-8")).toBe("export {}\n".repeat(moves ? 2 : 1));
        expect(dirs[1]).not.toBe(dirs[0]);
        expect(existsSync(dirs[0])).toBe(false);
      } finally { s.done(); }
    }
  }, T);

  test("main moving under a killed step: it is sent again from the new main only", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      const bases: string[] = [];
      let moved = "";
      const before = s.git(s.work, "rev-parse", "origin/main");
      const r = await s.run({ runStep: async (_cmd, _cwd, _log, env) => {
        bases.push(env!.CAST_SHIP_BASE!);
        if (bases.length > 1) return { code: 0, output: "" };
        moved = s.advanceMain("api/other.ts", "export {}\n");
        return { code: 143, output: "Terminated" };
      } });
      expect(r.code, r.line).toBe(0);
      expect(bases).toEqual([before, moved]);
    } finally { s.done(); }
  }, T);

  test("main changing what a step deployed while it ran: the change goes onto it and the step runs again before the merge", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      const from: string[] = [];
      let landed = "";
      const r = await s.run({
        runStep: async (_cmd, cwd) => {
          from.push(s.git(cwd, "rev-parse", "HEAD"));
          if (from.length === 1) landed = s.advanceMain("api/other.ts", "export const other = 1\n");
          return { code: 0, output: "" };
        },
      });
      expect(r.code).toBe(0);
      expect(from).toHaveLength(2);
      expect(s.git(s.work, "merge-base", "--is-ancestor", landed, from[1])).toBe("");
      expect(r.line).toBe(s.originMain());
    } finally { s.done(); }
  }, T);

  test("a step that leaves tracked files changed in the scratch tree does not stop the next round's rebase when main moves under it", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      const from: string[] = [];
      const r = await s.run({
        runStep: async (_cmd, cwd) => {
          from.push(s.git(cwd, "rev-parse", "HEAD"));
          // A deploy that rewrites generated files it does not commit (convex codegen, say).
          writeFileSync(join(cwd, "api/route.ts"), "export const generated = true\n");
          if (from.length === 1) s.advanceMain("api/other.ts", "export const other = 1\n");
          return { code: 0, output: "" };
        },
      });
      expect(r.code).toBe(0);
      expect(from).toHaveLength(2);
      expect(r.line).toBe(s.originMain());
      // What landed is the change as committed, never what the step left in the tree.
      expect(s.git(s.work, "show", `${r.line}:api/route.ts`)).toBe("export {}");
    } finally { s.done(); }
  }, T);

  test("main moving under the step's paths between the last check and the squash: the step runs again from main as it is after the merge", async () => {
    const s = setup({ advance: { file: "api/racing.ts", text: "export const racing = 1\n" }, after: { file: "later.txt", text: "later\n" } });
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      const from: string[] = [];
      const r = await s.run({ runStep: async (_cmd, cwd) => { from.push(s.git(cwd, "rev-parse", "HEAD")); return { code: 0, output: "" }; } });
      expect(r.code).toBe(0);
      expect(from).toHaveLength(2);
      // Not the landed commit (deploy.sh would refuse it as behind main), but main after it, which holds it.
      expect(from[1]).toBe(s.originMain());
      expect(from[1]).not.toBe(r.line);
      expect(s.git(s.work, "merge-base", "--is-ancestor", r.line, from[1])).toBe("");
      expect(s.git(s.work, "show", `${r.line}:api/racing.ts`)).toBe("export const racing = 1");
      const pass = s.posts.find((p) => p.path === "/cli/deploys/ship-pass")!.body;
      expect(pass).toMatchObject({ pushed: from[1], deploys: [{ name: "convex", stage: "before_push", ok: true, target: "backend" }] });
    } finally { s.done(); }
  }, T);

  test("the repository's lease is taken before the first step, waited on while another machine holds it, and released after the merge", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      let takes = 0;
      s.answers["/cli/repo-lease"] = (body) => body.op === "release" ? { released: true }
        : ++takes === 1 ? { held: false, holder: "cast ship checkout on host-2", since: Date.now() - 120_000, expires_at: Date.now() + 480_000 } : { held: true, expires_at: Date.now() + 600_000 };
      const order: string[] = [];
      const r = await s.run({ runStep: async () => { order.push("step"); return { code: 0, output: "" }; } });
      expect(r.code).toBe(0);
      expect(s.logged).toContain("waiting for the lease on o/r: behind cast ship checkout on host-2 (2m)");
      const leases = s.posts.filter((p) => p.path === "/cli/repo-lease");
      // Taken (after one wait), asked outright before the step and again before the merge, released at the end.
      expect(leases.map((p) => p.body.op)).toEqual(["take", "take", "renew", "renew", "release"]);
      // Every ask names the run, whose workspace scopes the lease (not the teams that connected the repository).
      expect(leases[0].body).toMatchObject({ repository: "o/r", run_id: "run_1", holder: expect.stringContaining(`the merge of PR #7 (run run_1) on `) });
      expect(leases.every((p) => p.body.run_id === "run_1")).toBe(true);
      // Released only after the merge was recorded.
      const at = (path: string) => s.posts.findIndex((p) => p.path === path);
      expect(s.posts.length - 1).toBe(s.posts.map((p) => p.body.op).lastIndexOf("release"));
      expect(at("/cli/line/merge/record")).toBeLessThan(s.posts.length - 1);
    } finally { s.done(); }
  }, T);

  test("a merge with no before-merge step still takes its turn: the lease is held from before the rebase to the landed sha", async () => {
    const s = setup();
    try {
      const head = s.branch("web/page.ts", "page\n");
      s.advanceMain("other.txt", "other\n");
      s.ci(head);
      const order: string[] = [];
      let takes = 0;
      s.answers["/cli/repo-lease"] = (body) => {
        order.push(`lease ${body.op}`);
        return body.op === "release" ? { released: true }
          : body.op === "take" && ++takes === 1 ? { held: false, holder: "the merge of PR #9 (run r9) on host-2", since: Date.now(), expires_at: Date.now() + 600_000, position: 2 }
          : { held: true, expires_at: Date.now() + 600_000 };
      };
      const record = s.answers["/cli/line/merge/record"];
      s.answers["/cli/line/merge/record"] = (body) => { order.push("merge recorded"); return record(body); };
      const r = await s.run({ scratch: async (repo, at) => { order.push("scratch tree"); return s.scratch(repo, at); } });
      expect(r.code).toBe(0);
      expect(s.git(s.work, "rev-parse", "origin/main")).toBe(r.line);
      expect(s.logged).toContain("waiting for the lease on o/r: 2nd in line behind the merge of PR #9 (run r9) on host-2 (0m)");
      // Waited in line before the worktree the rebase runs in, held to the merge, released after it was recorded.
      expect(order).toEqual(["lease take", "lease take", "scratch tree", "lease renew", "merge recorded", "lease release"]);
    } finally { s.done(); }
  }, T);

  // A personal workspace with no GitHub App, published checkout or deploy targets for the repository is refused its
  // lease, and a server older than the lease has none: a merge that deploys nothing has no turn to keep, so it merges.
  const unleasable = {
    "the server will not lease the repository to the run's workspace": "Run run_1 cannot lease o/r: neither its workspace nor any of your teams works on it.",
    "the server has no lease route": "this codecast server has no /cli/repo-lease route — it needs a newer deployment.",
  };
  for (const [why, refusal] of Object.entries(unleasable)) {
    test(`${why}: a merge with no before-merge step merges without the lease, saying so once`, async () => {
      const s = setup();
      try {
        const head = s.branch("web/page.ts", "page\n");
        s.ci(head);
        s.answers["/cli/repo-lease"] = () => { throw new Error(refusal); };
        const r = await s.run();
        expect(r.code).toBe(0);
        expect(s.git(s.work, "rev-parse", "origin/main")).toBe(r.line);
        expect(s.logged.filter((l) => l.includes("without the repository's turn"))).toEqual([`warning: merging without the repository's turn: ${refusal}`]);
        expect(s.posts.filter((p) => p.path === "/cli/repo-lease").map((p) => p.body.op)).toEqual(["take"]);
      } finally { s.done(); }
    }, T);

    test(`${why}: a merge with a before-merge step refuses (exit 2), deploying and merging nothing`, async () => {
      const s = setup();
      try {
        s.profile("deploy");
        const head = s.branch("api/route.ts", "export {}\n");
        s.ci(head);
        s.answers["/cli/repo-lease"] = () => { throw new Error(refusal); };
        const ran: string[] = [];
        const r = await s.run({ runStep: async (cmd) => { ran.push(cmd); return { code: 0, output: "" }; } });
        expect(r).toEqual({ code: 2, line: `convex must go out before the merge, and only under the lease on o/r's deploys, which could not be taken: ${refusal}` });
        expect(ran).toEqual([]);
        expect(s.merged()).toBe(false);
      } finally { s.done(); }
    }, T);
  }

  // An origin that is not github.com (an SSH host alias such as git@github-work:o/r) names no repository to lease.
  test("no repository named: a merge with no before-merge step merges without the lease, saying so once", async () => {
    const s = setup();
    try {
      const head = s.branch("web/page.ts", "page\n");
      s.ci(head);
      const r = await s.run({ repository: null });
      expect(r.code).toBe(0);
      expect(s.git(s.work, "rev-parse", "origin/main")).toBe(r.line);
      expect(s.logged.filter((l) => l.includes("without the repository's turn"))).toEqual(["warning: merging without the repository's turn: no GitHub repository is named for this checkout's origin"]);
      expect(s.posts.filter((p) => p.path === "/cli/repo-lease")).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("no repository named: a merge with a before-merge step refuses (exit 2), deploying and merging nothing", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      const ran: string[] = [];
      const r = await s.run({ repository: null, runStep: async (cmd) => { ran.push(cmd); return { code: 0, output: "" }; } });
      expect(r).toEqual({ code: 2, line: "convex must go out before the merge, and only under the lease on the repository's deploys, which could not be taken: no GitHub repository is named for this checkout's origin" });
      expect(ran).toEqual([]);
      expect(s.merged()).toBe(false);
    } finally { s.done(); }
  }, T);

  test("any other refusal of the lease refuses the merge (exit 2), even with no before-merge step", async () => {
    const s = setup();
    try {
      const head = s.branch("web/page.ts", "page\n");
      s.ci(head);
      s.answers["/cli/repo-lease"] = () => { throw new Error("No run run_1 you can lease a repository for."); };
      const r = await s.run();
      expect(r).toEqual({ code: 2, line: "could not take the lease on o/r's deploys: No run run_1 you can lease a repository for." });
      expect(s.merged()).toBe(false);
    } finally { s.done(); }
  }, T);

  test("a wait in line past its budget exits 4 having done nothing, keeping its place: the next visit asks with the same token", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      let free = false;
      s.answers["/cli/repo-lease"] = (body) => body.op === "release" ? { released: true }
        : free ? { held: true, expires_at: Date.now() + 600_000 } : { held: false, holder: "the merge of PR #9 on host-2", since: Date.now(), expires_at: Date.now() + 600_000, position: 3 };
      const steps: string[] = [];
      const runStep = async () => { steps.push("step"); return { code: 0, output: "" }; };
      const waited = await s.run({ leaseLineMs: 0, runStep });
      expect(waited).toEqual({ code: 4, line: "still waiting for the lease after 0m: 3rd in line behind the merge of PR #9 on host-2; nothing was done, and the run asks again in the same place" });
      const first = s.posts.filter((p) => p.path === "/cli/repo-lease");
      // Never released: the server keeps the place for its token.
      expect(first.map((p) => p.body.op)).toEqual(["take"]);
      expect(readFileSync(join(s.runDir, "merge-lease-token"), "utf-8")).toBe(first[0].body.token);
      expect(steps).toEqual([]);
      expect(s.merged()).toBe(false);
      free = true;
      const r = await s.run({ runStep });
      expect(r.code).toBe(0);
      const leases = s.posts.filter((p) => p.path === "/cli/repo-lease");
      expect(new Set(leases.map((p) => p.body.token))).toEqual(new Set([first[0].body.token]));
      expect(existsSync(join(s.runDir, "merge-lease-token"))).toBe(false);
    } finally { s.done(); }
  }, T);

  test("a SIGTERM (the runner ending the station) releases the lease before the station exits 143, waiting in line or holding it", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      const signals = new EventEmitter();
      const order: string[] = [];
      const exit = (code: number) => { order.push(`exit ${code}`); };
      s.answers["/cli/repo-lease"] = (body) => { order.push(`lease ${body.op}`); return body.op === "release" ? { released: true } : { held: true, expires_at: Date.now() + 600_000 }; };
      // Holding it: the signal comes while a before-merge step runs.
      await s.run({ signals, exit, runStep: async () => { signals.emit("SIGTERM"); await new Promise((r) => setTimeout(r, 50)); return { code: 0, output: "" }; } });
      expect(order.slice(0, order.indexOf("exit 143") + 1).filter((o) => o !== "lease renew")).toEqual(["lease take", "lease release", "exit 143"]);
      // One release, however many ask for it, and no listener left behind.
      expect(order.filter((o) => o === "lease release")).toHaveLength(1);
      expect(signals.listenerCount("SIGTERM")).toBe(0);

      // Waiting in line: it leaves the line at once rather than after another poll.
      order.length = 0;
      s.answers["/cli/repo-lease"] = (body) => {
        order.push(`lease ${body.op}`);
        if (body.op === "take") setTimeout(() => signals.emit("SIGTERM"), 10);
        return body.op === "release" ? { released: false } : { held: false, holder: "merge A", since: Date.now(), expires_at: Date.now() + 600_000, position: 2 };
      };
      const started = Date.now();
      const r = await s.run({ signals, exit });
      expect(Date.now() - started).toBeLessThan(4000);
      expect(r.code).toBe(2);
      await new Promise((res) => setTimeout(res, 20));
      // The first run merged the change, so this one, stopped while it waits to send its steps again, says merged.
      expect(order).toEqual(["lease take", "lease release", "exit 0"]);
      expect(signals.listenerCount("SIGTERM")).toBe(0);
    } finally { s.done(); }
  }, T);

  test("a SIGTERM while a step runs stops the step before the lease is released; a step that will not stop keeps the lease", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      const signals = new EventEmitter();
      const order: string[] = [];
      const exit = (code: number) => { order.push(`exit ${code}`); };
      s.answers["/cli/repo-lease"] = (body) => { order.push(`lease ${body.op}`); return body.op === "release" ? { released: true } : { held: true, expires_at: Date.now() + 600_000 }; };
      const ready = join(s.root, "ready");
      let group = 0;
      // A real step in its own process group: the signal arrives once it is running, as the runner's would.
      const step = (script: string) => async (_cmd: string, cwd: string, log: (l: string) => void, env: Record<string, string> = {}, onChild?: (c: any) => void) => {
        const ran = runShell(script, cwd, log, env, (child) => { group = child.pid!; onChild?.(child); });
        await pollUntil(() => existsSync(ready), "the step to start");
        signals.emit("SIGTERM");
        const r = await ran;
        order.push("step ended");
        return r;
      };
      // A deploy that takes a moment to stop on TERM: it has ended before the lease goes.
      await s.run({ signals, exit, runStep: step(`trap 'sleep 0.5; exit 143' TERM; touch ${ready}; sleep 20 & wait`) });
      await pollUntil(() => order.includes("exit 143"), "the station to exit");
      expect(order.slice(0, order.indexOf("exit 143") + 1).filter((o) => o !== "lease renew")).toEqual(["lease take", "step ended", "lease release", "exit 143"]);

      // A deploy that ignores TERM: the station exits inside the runner's grace without handing the lease on.
      order.length = 0;
      rmSync(ready, { force: true });
      const run = s.run({ signals, exit, runStep: step(`trap '' TERM; touch ${ready}; sleep 30`) });
      await pollUntil(() => order.includes("exit 143"), "the station to exit", { ms: 15_000 });
      expect(order.filter((o) => o !== "lease renew")).toEqual(["lease take", "exit 143"]);
      process.kill(-group, "SIGKILL");
      await run;
    } finally { s.done(); }
  }, T);

  // ct-111614: deploy.sh sat 48 minutes as a bash with no child, no CPU and no output while the station renewed the
  // lease, and every landing behind it (red main's fixes included) waited until a person cancelled the run.
  test("a step that shows no progress loses the lease to the line and is stopped; the station refuses (exit 2) saying why, merging nothing", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      let group = 0;
      // Whether the stalled step's group still lived when the lease went back: it must not, or the next in line deploys
      // beside a step that was only starved and wakes.
      let aliveAtRelease: boolean | null = null;
      const alive = () => { try { process.kill(-group, 0); return true; } catch { return false; } };
      s.answers["/cli/repo-lease"] = (body) => body.op === "release" ? (aliveAtRelease ??= group ? alive() : null, { released: true }) : { held: true, expires_at: Date.now() + 600_000 };
      // A real step that prints once and then sits: no output, no CPU, no process starting or ending.
      const step = async (cmd: string, cwd: string, log: (l: string) => void, env: Record<string, string> = {}, onChild?: (c: any) => void) =>
        runShell("echo starting; exec sleep 60", cwd, log, env, (child) => { group = child.pid!; onChild?.(child); });
      const started = Date.now();
      const r = await s.run({ runStep: step, stallMs: 1500, renewMs: 100 });
      expect(r.code).toBe(2);
      expect(r.line).toContain("stopped at convex: convex showed no progress");
      expect(r.line).toContain("the lease on o/r's deploys went to the next in line once it had stopped; nothing merged");
      // Stopped well before the step would have ended by itself, with its whole group gone.
      expect(Date.now() - started).toBeLessThan(30_000);
      expect(() => process.kill(-group, 0)).toThrow();
      expect(s.merged()).toBe(false);
      expect(s.logged.some((l) => l.includes("giving up the lease on o/r: convex showed no progress"))).toBe(true);
      const leases = s.posts.filter((p) => p.path === "/cli/repo-lease");
      expect(leases.some((p) => p.body.op === "release")).toBe(true);
      expect(aliveAtRelease as boolean | null).toBe(false);
      // Every renewal told the server how long the step had been idle and what it was.
      expect(leases.filter((p) => p.body.op === "renew" && p.body.idle_ms !== undefined).every((p) => p.body.doing === "convex" || p.body.doing === "")).toBe(true);
    } finally { s.done(); }
  }, T);

  test("a lease lost while a step runs stops that step: it never deploys on under a lease the next in line may hold", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      let group = 0;
      s.answers["/cli/repo-lease"] = (body) => body.op === "release" ? { released: true }
        : body.op === "take" || !group ? { held: true, expires_at: Date.now() + 600_000 }
        : { held: false, holder: "landing B", since: Date.now(), expires_at: Date.now() + 600_000 };
      const step = async (cmd: string, cwd: string, log: (l: string) => void, env: Record<string, string> = {}, onChild?: (c: any) => void) =>
        runShell("while true; do echo working; sleep 0.2; done", cwd, log, env, (child) => { group = child.pid!; onChild?.(child); });
      const started = Date.now();
      const r = await s.run({ runStep: step, renewMs: 100 });
      expect(r.code).toBe(2);
      expect(r.line).toContain("the lease on o/r's deploys was lost while convex ran, so it was stopped");
      // Why, in the line the station ends on: who has it, and how long the server went without hearing from this one.
      expect(r.line).toMatch(/so it was stopped \(landing B holds it; the server last answered a renewal \d+s ago/);
      expect(Date.now() - started).toBeLessThan(30_000);
      // Linux answers for a killed child until it is reaped, which can be just after the step closed.
      await pollUntil(() => { try { process.kill(-group, 0); return false; } catch { return true; } }, "the step's group to be gone");
      expect(s.merged()).toBe(false);
    } finally { s.done(); }
  }, T);

  test("a healthy long step keeps the lease: one that keeps working past the stall bound merges", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      s.answers["/cli/repo-lease"] = (body) => body.op === "release" ? { released: true } : { held: true, expires_at: Date.now() + 600_000 };
      // Quiet on its output, but busy: it spends CPU for three times the stall bound, as a typecheck under load does.
      const step = async (cmd: string, cwd: string, log: (l: string) => void, env: Record<string, string> = {}, onChild?: (c: any) => void) =>
        runShell(`end=$(( $(date +%s) + 4 )); while [ $(date +%s) -lt $end ]; do :; done`, cwd, log, env, onChild);
      const r = await s.run({ runStep: step, stallMs: 1500, renewMs: 100 });
      expect(r.code).toBe(0);
      expect(s.merged()).toBe(true);
      expect(s.logged.some((l) => l.includes("giving up the lease"))).toBe(false);
    } finally { s.done(); }
  }, T);

  // On a Mac deploy.sh re-runs itself as a launchd job, and the step's group holds only the relay polling it
  // (interactiveJob.ts): busy forever, whatever the job does. Once the relay creates the step's progress file, that file
  // alone is the step's proof.
  const relayed = (script: string) => async (_cmd: string, cwd: string, log: (l: string) => void, env: Record<string, string> = {}, onChild?: (c: any) => void) =>
    runShell(script, cwd, log, env, onChild);
  test("a relayed step whose job stops moving loses the lease, however busy its relay's polling keeps the group", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      s.answers["/cli/repo-lease"] = (body) => body.op === "release" ? { released: true } : { held: true, expires_at: Date.now() + 600_000 };
      // The relay: creates the file, then polls (a child every 50 ms, CPU each time) and never touches it again.
      const r = await s.run({ runStep: relayed(`touch "$CAST_STEP_PROGRESS_FILE"; while :; do sleep 0.05; done`), stallMs: 1500, renewMs: 100 });
      expect(r.code).toBe(2);
      expect(r.line).toContain("stopped at convex: convex showed no progress");
      expect(s.merged()).toBe(false);
    } finally { s.done(); }
  }, T);

  test("a relayed step whose job keeps moving keeps the lease and merges", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      s.answers["/cli/repo-lease"] = (body) => body.op === "release" ? { released: true } : { held: true, expires_at: Date.now() + 600_000 };
      // The relay touches the file as the job's processes move, for three times the stall bound, then the job ends.
      const r = await s.run({ runStep: relayed(`for i in $(seq 1 15); do touch "$CAST_STEP_PROGRESS_FILE"; sleep 0.3; done`), stallMs: 1500, renewMs: 100 });
      expect(r.code).toBe(0);
      expect(s.merged()).toBe(true);
    } finally { s.done(); }
  }, T);

  test("a station signalled after its change merged says merged (exit 0, the sha), never Not merged", async () => {
    const signals = new EventEmitter();
    const codes: number[] = [];
    const said: string[] = [];
    const log = console.log;
    console.log = (l: string) => { said.push(String(l)); };
    const off = stopOnSignal({ signals, exit: (c: number) => { codes.push(c); } } as any, new AbortController(), async () => {});
    try {
      noteLanded("a".repeat(40));
      signals.emit("SIGTERM");
      await pollUntil(() => codes.length > 0, "the station to exit");
      expect(codes).toEqual([0]);
      expect(said).toContain("a".repeat(40));
    } finally {
      console.log = log;
      off();
      noteLanded(null);
    }
  }, T);

  /** A step that records the tree it ran from; on its first run, someone pushes to the branch so GitHub refuses the
   *  pinned head and nothing merges. */
  const latePush = (s: ReturnType<typeof setup>, from: string[]) => async (_cmd: string, cwd: string) => {
    from.push(s.git(cwd, "rev-parse", "HEAD"));
    if (from.length === 1) {
      s.git(s.work, "checkout", "-q", BRANCH);
      s.commit("api/route.ts", "export const late = 1\n", "late push");
      s.git(s.work, "push", "-q", "origin", BRANCH);
      s.git(s.work, "checkout", "-q", "main");
    }
    return { code: 0, output: "" };
  };

  test("a merge refused after a step went out sends that step again from main, records it, and says so", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      const from: string[] = [];
      const r = await s.run({ runStep: latePush(s, from) });
      expect(r.code).toBe(2);
      const main = s.originMain();
      expect(r.line).toBe(`gh pr merge failed: Head branch was modified. Review and try the merge again.; nothing merged, so backend went out again from main at ${main.slice(0, 10)}`);
      expect(from).toEqual([from[0], main]);
      expect(s.posts.find((p) => p.path === "/cli/deploys/ship-pass")!.body).toMatchObject({ pushed: main, deploys: [{ name: "convex", ok: true, target: "backend" }] });
      // All of it under the lease, released last.
      expect(s.posts.at(-1)).toMatchObject({ path: "/cli/repo-lease", body: { op: "release" } });
    } finally { s.done(); }
  }, T);

  test("a lease lost before the merge refuses (exit 2): main goes out again if the lease is taken back, else the line says what is deployed", async () => {
    for (const back of [true, false]) {
      const s = setup();
      try {
        s.profile("deploy");
        const head = s.branch("api/route.ts", "export {}\n");
        s.ci(head);
        let renews = 0;
        // The first renew (before the step) holds; the next (before the merge) finds another holder.
        s.answers["/cli/repo-lease"] = (body) => body.op === "release" ? { released: true }
          : body.op === "renew" ? (++renews === 1 ? { held: true, expires_at: 0 } : { held: false, holder: "the merge of PR #9 on host-2", since: 0, expires_at: 0 })
          : renews === 0 || back ? { held: true, expires_at: 0 } : { held: false, holder: "the merge of PR #9 on host-2", since: 0, expires_at: 0 };
        const from: string[] = [];
        const r = await s.run({ leaseWaitMs: 1, runStep: async (_cmd, cwd) => { from.push(s.git(cwd, "rev-parse", "HEAD")); return { code: 0, output: "" }; } });
        expect(r.code).toBe(2);
        expect(s.merged()).toBe(false);
        const lost = "the lease on o/r's deploys was lost before the merge (the merge of PR #9 on host-2 holds it; the server last answered a renewal 0s ago, and a lease not renewed for ten minutes goes to the next in line)";
        if (back) {
          expect(r.line.replace(/\d+s ago, at [\d:]+ UTC/, "0s ago")).toBe(`${lost}; nothing merged, so backend went out again from main at ${s.originMain().slice(0, 10)}`);
          expect(from).toHaveLength(2);
        } else {
          expect(r.line.replace(/\d+s ago, at [\d:]+ UTC/, "0s ago")).toBe(`${lost}; backend is deployed at ${from[0].slice(0, 10)} but nothing merged, and the lease on o/r's deploys could not be taken back, so it was not sent again from main`);
          expect(s.logged).toContain("the lease on o/r's deploys was lost after a step went out; waiting for it to send main again");
          expect(from).toHaveLength(1);
        }
      } finally { s.done(); }
    }
  }, { timeout: 120_000 });

  test("the steps come from main's line profile: a change that rewrites its own before-merge step still gets main's", async () => {
    const s = setup();
    try {
      s.profile("deploy-from-main");
      s.git(s.work, "checkout", "-q", "-b", BRANCH);
      s.write(s.work, ".codecast/workspace.toml", `[[ship.deploy]]\nname = "convex"\nwhen = ["nothing/**"]\nrun = "skip-the-deploy"\nstage = "before_push"\n`);
      const head = s.commit("api/route.ts", "export {}\n", "change edits its own deploy");
      s.git(s.work, "push", "-q", "origin", BRANCH);
      s.git(s.work, "checkout", "-q", "main");
      s.ci(head);
      const ran: string[] = [];
      const r = await s.run({ runStep: async (cmd) => { ran.push(cmd); return { code: 0, output: "" }; } });
      expect(r.code).toBe(0);
      expect(ran).toEqual(["deploy-from-main"]);
    } finally { s.done(); }
  }, T);

  test("main's [ship] holding a key this cast does not read (a misspelled deploy table) refuses (exit 2) and merges nothing", async () => {
    const s = setup();
    try {
      s.onMain({ ".codecast/workspace.toml": `[[ship.deploys]]\nname = "convex"\nwhen = ["api/**"]\nrun = "deploy"\nstage = "before_push"\n` });
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      const r = await s.run({ runStep: async () => { throw new Error("no step runs"); } });
      expect(r).toEqual({ code: 2, line: ".codecast/workspace.toml: [ship] 'deploys' is not a key this cast reads, so it does not ship: a newer cast's setting? cast update; a typo? fix it" });
      expect(s.merged()).toBe(false);
    } finally { s.done(); }
  }, T);

  test("a merge an earlier attempt landed before it could finish: rerun, it sends the before-merge steps again from main and records them", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      expect((await s.run({ runStep: async () => ({ code: 0, output: "" }) })).code).toBe(0);
      const landed = s.gh().mergeCommit!;
      s.posts.length = 0;
      const from: string[] = [];
      const r = await s.run({ runStep: async (_cmd, cwd) => { from.push(s.git(cwd, "rev-parse", "HEAD")); return { code: 0, output: "" }; } });
      expect(r).toEqual({ code: 0, line: landed });
      expect(from).toEqual([s.originMain()]);
      expect(s.posts.find((p) => p.path === "/cli/deploys/ship-pass")!.body).toMatchObject({ pushed: s.originMain(), deploys: [{ name: "convex", ok: true, target: "backend" }] });
    } finally { s.done(); }
  }, T);
});

describe("cast flow merge: one at a time, in a tree of its own", () => {
  test("waits for the repository's merge lock while a live station holds it, then merges", async () => {
    const s = setup();
    try {
      const head = s.branch("b.txt", "bee\n");
      s.ci(head);
      const holder = spawn("sleep", ["3"]);
      mkdirSync(join(s.work, ".git", "codecast"), { recursive: true });
      writeFileSync(join(s.work, ".git", "codecast", "merge.lock"), String(holder.pid));
      const started = Date.now();
      const r = await s.run();
      expect(r.code).toBe(0);
      expect(Date.now() - started).toBeGreaterThan(2000);
      expect(s.logged).toContain(`waiting for the merge already running in this checkout (pid ${holder.pid}) to finish`);
    } finally { s.done(); }
  }, T);

  test("the lock is free as the next landing gets the lease, before this one tidies its tree up", async () => {
    const s = setup();
    try {
      s.ci(s.branch("b.txt", "bee\n"));
      const lock = join(s.work, ".git", "codecast", "merge.lock");
      const held: string[] = [];
      const see = (when: string) => held.push(`${when}: ${existsSync(lock)}`);
      const lease = s.answers["/cli/repo-lease"];
      s.answers["/cli/repo-lease"] = (body) => { if (body.op === "release") see("lease released"); return lease ? lease(body) : body.op === "release" ? { released: true } : { held: true, expires_at: Date.now() + 600_000 }; };
      const r = await s.run({ scratch: async (repo, at) => { const t = await s.scratch(repo, at); return { ...t, release: async () => { see("tree released"); await t.release(); } }; } });
      expect(r.code).toBe(0);
      expect(held).toEqual(["lease released: true", "tree released: false"]);
    } finally { s.done(); }
  }, T);

  test("the real land place: the tool's own under the main checkout, set up only for a step, kept and recorded after", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      s.ci(head);
      const at: string[] = [];
      const { listStates } = await import("../workspace/contract.js");
      let marked: unknown = null;
      const r = await s.run({ scratch: undefined, runStep: async (_cmd, cwd) => {
        at.push(cwd);
        marked = listStates(s.work).find((w) => cwd.endsWith(w.name))?.purpose ?? null;
        return { code: 0, output: "" };
      } });
      expect(r.code).toBe(0);
      const place = join(realpathSync(s.work), ".codecast", "worktrees", "land-place-1");
      expect(at[0]).toBe(place);
      expect(marked).toMatchObject({ kind: "land-place", pid: process.pid });
      // Kept for the next landing, at a commit it recorded, with its lock gone.
      expect(listStates(s.work).map((w) => w.name)).toEqual(["land-place-1"]);
      const records = join(s.work, ".git", "codecast", "land-scratch");
      expect(readFileSync(join(records, "land-place-1.head"), "utf-8").trim()).toBe(s.git(place, "rev-parse", "HEAD"));
      expect(existsSync(join(records, "land-place-1.lock"))).toBe(false);
      expect(s.git(s.work, "branch", "--list", "codecast/merge-scratch-*")).toBe("");
    } finally { s.done(); }
  }, { timeout: 180_000 });

  test("the real land place: a killed step runs again in the next place, and its own is put back and kept", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      s.ci(s.branch("api/route.ts", "export {}\n"));
      const at: string[] = [];
      const seen = join(s.root, "seen");
      const r = await s.run({ scratch: undefined, runStep: async (_cmd, cwd, log, env, onChild) => {
        at.push(cwd);
        return runShell(at.length === 1 ? "echo partial > api/route.ts; echo partial > api/stray.ts; kill -TERM $$" : `cat api/*.ts > ${seen}`, cwd, log, env, onChild);
      } });
      expect(r.code, r.line).toBe(0);
      expect(at.map((p) => p.split("/").pop())).toEqual(["land-place-1", "land-place-2"]);
      expect(readFileSync(seen, "utf-8")).toBe("export {}\n");
      const records = join(s.work, ".git", "codecast", "land-scratch");
      for (const place of at) {
        expect(s.git(place, "status", "--porcelain")).toBe("");
        expect(readFileSync(join(records, `${place.split("/").pop()}.head`), "utf-8").trim()).toBe(s.git(place, "rev-parse", "HEAD"));
      }
    } finally { s.done(); }
  }, { timeout: 180_000 });
});
