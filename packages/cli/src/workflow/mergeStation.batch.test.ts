import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "../proc.js";
import { T, setup } from "./mergeStation.testkit";
import { defaultExec, type Exec } from "../lineMerge";
import { BATCH_MAX, carryCommits, withRunTrailer } from "./landBatch";
import { MATE_HOLDER, RUN, fast, holderClone, line, mate, mateLands, onOrigin, subjects, type Setup } from "./mergeStation.batch.testkit";

// The waiting half of Land as a merge queue (landBatch.ts): a `cast ship land` that waits in line leaves its head on
// land/<runId> and a note naming it, and stops waiting when a holder ahead landed it (its Codecast-Run trailer on main:
// exit 0, merge.json, no before-merge step) or left it a red marker on land-red/<runId> (exit 7 with the brief). With
// no holder batching, it lands its own change as before, carrying the trailer.

delete process.env.task_id;

const inLine = { held: false, holder: "the landing of 0123456789 (run run_0) on host-2", since: Date.now(), expires_at: Date.now() + 600_000, position: 2 };
const held = () => ({ held: true, expires_at: Date.now() + 600_000 });

/** A holder ahead in line lands its own change and the waiting run's land/<runId> on top, carried with the run's trailer
 *  (step 2's batch, done by hand). Returns the commit that carries the run. */
function holderLands(s: Setup, runId = RUN): string {
  const dir = holderClone(s);
  s.write(dir, "holder.txt", "the holder's own change\n");
  s.git(dir, "add", "holder.txt");
  s.git(dir, "commit", "-q", "-m", "holder's change");
  s.git(dir, "fetch", "-q", "origin", `refs/heads/land/${runId}`);
  s.git(dir, "cherry-pick", "FETCH_HEAD");
  s.git(dir, "commit", "-q", "--amend", "-m", `${s.git(dir, "log", "-1", "--format=%B", "HEAD")}\n\n${"Codecast-Run"}: ${runId}`);
  s.git(dir, "push", "-q", "origin", "HEAD:main");
  return s.git(dir, "rev-parse", "HEAD");
}

/** A holder's stack, unpushed: its own change, then `change` (a commit or land/<runId>) carried onto it with the run's
 *  trailer, as step 2 stacks a mate. Returns the carried commit, the one CI reads red. */
function holderStacks(s: Setup, change = `refs/heads/land/${RUN}`, runId = RUN): string {
  const dir = holderClone(s);
  s.write(dir, "holder.txt", "the holder's own change\n");
  s.git(dir, "add", "holder.txt");
  s.git(dir, "commit", "-q", "-m", "holder's change");
  s.git(dir, "fetch", "-q", "origin", change);
  s.git(dir, "cherry-pick", "FETCH_HEAD");
  s.git(dir, "commit", "-q", "--amend", "-m", `${s.git(dir, "log", "-1", "--format=%B", "HEAD")}\n\nCodecast-Run: ${runId}`);
  const sha = s.git(dir, "rev-parse", "HEAD");
  s.git(dir, "push", "-q", "origin", `${sha}:refs/heads/holder-stack-${sha.slice(0, 10)}`);
  return sha;
}

/** A holder's batch went red on `parent`: the marker commit on land-red/<runId> holding the brief. */
function redMarker(s: Setup, parent: string, brief: string, runId = RUN): string {
  const dir = holderClone(s);
  const marker = s.git(dir, "commit-tree", `${parent}^{tree}`, "-p", parent, "-m", brief);
  s.git(dir, "push", "-q", "origin", `${marker}:refs/heads/land-red/${runId}`);
  return marker;
}

describe("cast ship land waiting in line", () => {
  test("a Land that waits pushes its head to land/<runId>, notes it on its place, lands alone once it holds the lease, and takes the branch away", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const seen: Array<{ note?: string; branch: string }> = [];
      let takes = 0;
      s.answers["/cli/repo-lease"] = (body) => {
        if (body.op !== "take") return body.op === "release" ? { released: true } : held();
        seen.push({ note: body.note, branch: onOrigin(s, `refs/heads/land/${RUN}`) });
        return ++takes < 4 ? inLine : held();
      };
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(s.marked(r.line, head)).toBe(true);
      expect(s.originMain()).toBe(r.line);
      // The first ask is before the line said wait; every ask after it carries the note naming the pushed head.
      expect(seen[0]).toEqual({ note: undefined, branch: "" });
      for (const ask of seen.slice(1)) {
        expect(JSON.parse(ask.note!)).toMatchObject({ v: 1, run: RUN, branch: `land/${RUN}`, sha: head });
        expect(ask.branch).toBe(head);
      }
      expect(seen.length).toBe(4);
      expect(onOrigin(s, `refs/heads/land/${RUN}`)).toBe("");
    } finally { s.done(); }
  }, T);

  test("a Land that waits in line sends none of a person's tags, though push.followTags is on", async () => {
    const s = setup();
    try {
      s.git(s.work, "config", "push.followTags", "true");
      const head = s.branch("feature.txt", "new\n");
      s.git(s.work, "tag", "-a", "mine", "-m", "mine", `${head}^`);
      let takes = 0, waitingAt = "";
      s.answers["/cli/repo-lease"] = (body) => {
        if (body.op !== "take") return body.op === "release" ? { released: true } : held();
        waitingAt ||= onOrigin(s, `refs/heads/land/${RUN}`);
        return ++takes < 4 ? inLine : held();
      };
      expect((await s.land(head, fast)).code).toBe(0);
      expect(waitingAt).toBe(head);
      expect(s.git(s.work, "ls-remote", "--tags", "origin")).toBe("");
    } finally { s.done(); }
  }, T);

  test("a holder ahead landed it: the wait ends with exit 0 naming the holder's commit, no before-merge step and no push of its own", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/route.ts", "export {}\n");
      const steps: string[] = [];
      let takes = 0, carried = "";
      s.answers["/cli/repo-lease"] = (body) => {
        if (body.op !== "take") return body.op === "release" ? { released: true } : held();
        if (++takes === 3) carried = holderLands(s);
        return inLine;
      };
      const r = await s.land(head, { ...fast, runStep: async (cmd) => { steps.push(cmd); return { code: 0, output: "" }; } });
      expect(r).toEqual({ code: 0, line: carried });
      expect(s.originMain()).toBe(carried);
      expect(JSON.parse(readFileSync(join(s.runDir, "merge.json"), "utf-8"))).toEqual({ sha: carried, pr: null, url: `https://github.com/o/r/commit/${carried}` });
      expect(s.posts.find((p) => p.path === "/cli/line/merge/record")!.body).toMatchObject({ run_id: RUN, sha: carried, into: "main", observed: true });
      expect(steps).toEqual([]);
      expect(s.posts.some((p) => p.path === "/cli/deploys/ship-pass")).toBe(false);
      // It left the line, and its branch with it.
      expect(s.posts.filter((p) => p.path === "/cli/repo-lease").at(-1)!.body.op).toBe("release");
      expect(onOrigin(s, `refs/heads/land/${RUN}`)).toBe("");
      expect(s.logged.some((l) => l.includes(`is on main already, as ${carried.slice(0, 10)}, carried there with its run's trailer`))).toBe(true);
    } finally { s.done(); }
  }, T);

  test("a holder that landed it just before the lease came to it: found once held, the lease released, nothing pushed again", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      let takes = 0, carried = "";
      s.answers["/cli/repo-lease"] = (body) => {
        if (body.op !== "take") return body.op === "release" ? { released: true } : held();
        if (++takes === 2) { carried = holderLands(s); return held(); }
        return inLine;
      };
      // Looks on origin far apart: the last look came before the holder pushed.
      const r = await s.land(head, { line: { pollMs: 20, checkMs: 60 * 60_000 } });
      expect(r).toEqual({ code: 0, line: carried });
      expect(s.originMain()).toBe(carried);
      expect(s.posts.filter((p) => p.path === "/cli/repo-lease").map((p) => p.body.op)).toEqual(["take", "take", "release"]);
    } finally { s.done(); }
  }, T);

  test("already on main by its trailer when the station starts (a visit after the holder landed it): exit 0 without asking the line", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      s.git(s.work, "push", "-q", "origin", `${head}:refs/heads/land/${RUN}`);
      const carried = holderLands(s);
      const r = await s.land(head, fast);
      expect(r).toEqual({ code: 0, line: carried });
      expect(s.posts.some((p) => p.path === "/cli/repo-lease")).toBe(false);
    } finally { s.done(); }
  }, T);

  test("a red marker from a batch ahead: exit 7 with its brief, the marker and land/<runId> taken off origin, nothing landed", async () => {
    const s = setup();
    try {
      const main = s.main();
      const head = s.branch("feature.txt", "new\n");
      const brief = "CI (acme-ci) failed on a batch of 3 at 0123456789; this change was the first red.\n\ntest-cli\n  src/sum.test.ts:3  adds";
      let takes = 0;
      s.answers["/cli/repo-lease"] = (body) => {
        if (body.op === "park") return { parked: true, until: Date.now() + 600_000 };
        if (body.op !== "take") return body.op === "release" ? { released: true } : held();
        if (++takes === 3) redMarker(s, holderStacks(s), brief);
        return inLine;
      };
      const r = await s.land(head, fast);
      expect(r).toEqual({ code: 7, line: brief });
      expect(s.originMain()).toBe(main);
      expect(onOrigin(s, `refs/heads/land-red/${RUN}`)).toBe("");
      expect(onOrigin(s, `refs/heads/land/${RUN}`)).toBe("");
      // Its place is parked, and the fixed change asks again as the same waiter.
      const asks = () => s.posts.filter((p) => p.path === "/cli/repo-lease").map((p) => p.body);
      expect(asks().map((b) => b.op)).toEqual(["take", "take", "take", "park"]);
      s.answers["/cli/repo-lease"] = (body) => (body.op === "release" ? { released: true } : held());
      expect((await s.land(head, fast)).code).toBe(0);
      expect(new Set(asks().map((b) => b.token)).size).toBe(1);
    } finally { s.done(); }
  }, T);

  test("found red between two visits: the place the first one kept is parked, not given up", async () => {
    const s = setup();
    try {
      s.answers["/cli/repo-lease"] = (body) => (body.op === "park" ? { parked: true, until: Date.now() + 600_000 } : inLine);
      const asks = () => s.posts.filter((p) => p.path === "/cli/repo-lease").map((p) => p.body);
      const brief = "CI is red on it: fix it";
      const next = s.branch("later.txt", "new\n");
      expect((await s.land(next, { ...fast, leaseLineMs: 0 })).code).toBe(4);
      const token = asks().at(-1)!.token;
      redMarker(s, next, brief);
      expect((await s.land(next, fast)).code).toBe(7);
      expect(asks().at(-1)).toMatchObject({ op: "park", token });
      expect(readFileSync(join(s.runDir, "merge-lease-token"), "utf-8")).toBe(token);
    } finally { s.done(); }
  }, T);

  test("a red marker on a stack of an older attempt of the run (its trailer, not this head's edits) is taken off and read as nothing", async () => {
    const s = setup();
    try {
      // The run's older head, stacked by a holder with the run's trailer; the run has since been fixed.
      const older = s.branch("feature.txt", "old\n");
      s.git(s.work, "push", "-q", "origin", `${older}:refs/heads/land/${RUN}`);
      redMarker(s, holderStacks(s), "the older attempt's brief");
      s.git(s.work, "checkout", "-q", "change");
      const head = s.commit("feature.txt", "fixed\n", "fix the feature");
      s.git(s.work, "checkout", "-q", "main");
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(s.git(s.work, "show", `${r.line}:feature.txt`)).toBe("fixed");
      expect(onOrigin(s, `refs/heads/land-red/${RUN}`)).toBe("");
      expect(onOrigin(s, `refs/heads/land/${RUN}`)).toBe("");
    } finally { s.done(); }
  }, T);

  test("a visit that ran out its wait keeps its place and land/<runId> (exit 4); the next visit, granted at once, lands and takes the branch away", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      let free = false;
      const takes: Array<string | undefined> = [];
      s.answers["/cli/repo-lease"] = (body) => {
        if (body.op !== "take") return body.op === "release" ? { released: true } : held();
        takes.push(body.token);
        return free ? held() : inLine;
      };
      const first = await s.land(head, { ...fast, leaseLineMs: 200 });
      expect(first.code).toBe(4);
      expect(onOrigin(s, `refs/heads/land/${RUN}`)).toBe(head);
      expect(s.posts.some((p) => p.path === "/cli/repo-lease" && p.body.op === "release")).toBe(false);
      free = true;
      const asked = takes.length;
      const second = await s.land(head, fast);
      expect(second.code).toBe(0);
      expect(s.marked(second.line, head)).toBe(true);
      // Asked once, in the place the first visit kept.
      expect(takes.slice(asked)).toEqual([takes[0]]);
      expect(onOrigin(s, `refs/heads/land/${RUN}`)).toBe("");
    } finally { s.done(); }
  }, T);

  test("a visit that finds itself landed before asking the line gives up the place an earlier visit kept, and its land/<runId>", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      s.git(s.work, "push", "-q", "origin", `${head}:refs/heads/land/${RUN}`);
      writeFileSync(join(s.runDir, "merge-lease-token"), "kept-token\n");
      const carried = holderLands(s);
      const r = await s.land(head, fast);
      expect(r).toEqual({ code: 0, line: carried });
      const leases = s.posts.filter((p) => p.path === "/cli/repo-lease");
      expect(leases.map((p) => [p.body.op, p.body.token])).toEqual([["release", "kept-token"]]);
      expect(onOrigin(s, `refs/heads/land/${RUN}`)).toBe("");
    } finally { s.done(); }
  }, T);

  test("a red marker about another commit is taken off and read as nothing: the Land goes on and lands", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      redMarker(s, s.main(), "an older attempt's brief");
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(s.marked(r.line, head)).toBe(true);
      expect(onOrigin(s, `refs/heads/land-red/${RUN}`)).toBe("");
    } finally { s.done(); }
  }, T);
});

describe("cast ship land's run trailer", () => {
  test("a rebased landing of several commits carries the run on its last commit only, and only once", async () => {
    const s = setup();
    try {
      s.git(s.work, "checkout", "-q", "-b", "change");
      s.commit("one.txt", "one\n", "first of two");
      const head = s.commit("two.txt", "two\n", "second of two\n\nCodecast-Session: jx7abcd");
      s.git(s.work, "checkout", "-q", "main");
      const theirs = s.advanceMain("other.txt", "theirs\n");
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      s.git(s.work, "fetch", "-q", "origin");
      expect(s.git(s.work, "rev-parse", `${r.line}~2`)).toBe(theirs);
      expect(s.git(s.work, "log", "-1", "--format=%B", r.line)).toBe("second of two\n\nCodecast-Session: jx7abcd\nCodecast-Run: run_1");
      expect(s.git(s.work, "log", "-1", "--format=%B", `${r.line}^`)).toBe("first of two");
    } finally { s.done(); }
  }, T);

  test("the same commit marked twice, later and in another tree, is the same sha, and no hook runs on the amend", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const hooks = join(s.root, "hooks");
      mkdirSync(hooks);
      writeFileSync(join(hooks, "prepare-commit-msg"), `#!/bin/sh\necho HOOKED >> "$1"\n`);
      chmodSync(join(hooks, "prepare-commit-msg"), 0o755);
      s.git(s.work, "config", "core.hooksPath", hooks);
      const mark = async () => {
        const tree = await s.scratch(s.work, head);
        try {
          const r = withRunTrailer(defaultExec, tree.path, RUN);
          if (!("sha" in r)) throw new Error(r.failed);
          return r.sha;
        } finally { await tree.release(); }
      };
      const one = await mark();
      await new Promise((r) => setTimeout(r, 1100));
      const two = await mark();
      expect(two).toBe(one);
      expect(s.marked(one, head)).toBe(true);
      expect(s.git(s.work, "log", "-1", "--format=%cn %ce %cd", one)).toBe(s.git(s.work, "log", "-1", "--format=%cn %ce %cd", head));
    } finally { s.done(); }
  }, T);

  test("with the landing gate on, a pass of the head before its trailer counts: no CI run is asked for the same tree", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const asked: string[] = [];
      s.answers["/cli/ci/gate"] = () => ({ on: true, name: "acme-ci" });
      s.answers["/cli/ci/show"] = (b) => (b.sha === head ? { requests: [], runs: [{ kind: "runner", run_kind: "main", name: "acme-ci", status: "completed", conclusion: "success" }] } : { requests: [], runs: [] });
      s.answers["/cli/ci/request"] = (b) => { asked.push(b.sha); return { status: "requested", conclusion: null }; };
      const r = await s.land(head, { ...fast, landingCi: { sleep: async () => {}, budgetMs: 60_000 } });
      expect(r.code).toBe(0);
      expect(s.marked(r.line, head)).toBe(true);
      expect(asked).toEqual([]);
    } finally { s.done(); }
  }, T);
});

// The holder's half (step 2): with the landing gate on, the Land holding the lease stacks the landings waiting
// directly behind it onto its own tip, runs CI once on the top, sends the before-merge steps once from the top and
// pushes it; each mate then finds itself on main by its trailer and lands with no steps of its own.
describe("cast ship land holding the lease: a batch", () => {
  test("three landings go together: one CI run and one Convex step from the top, one deploy record naming every run, and each mate lands by its trailer", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/holder.ts", "export const holder = 1\n");
      const two = mate(s, "run_2", [["web/two.ts", "two\n"], ["web/two-more.ts", "more\n"]], "ct-2");
      const three = mate(s, "run_3", [["api/three.ts", "export const three = 3\n"]], "ct-3");
      const four = mate(s, "run_4", [["web/four.ts", "four\n"]]);
      // A deploy waiting between the mates keeps its turn: the batch stops there, and run_4 behind it lands in its own.
      const p = line(s, [two.place, three.place, { holder: "cast ship checkout on host-9", since: Date.now() }, four.place]);
      const steps: Array<{ tip: string; head: string }> = [];
      const r = await s.land(head, { ...fast, runStep: async (_cmd, cwd, _log, env) => { steps.push({ tip: env!.CAST_SHIP_TIP, head: s.git(cwd, "rev-parse", "HEAD") }); return { code: 0, output: "" }; } });
      expect(r.code).toBe(0);
      const top = s.originMain();
      // The holder's own commit, then run_2's two commits and run_3's one, nothing between or squashed.
      expect(s.marked(r.line, head)).toBe(true);
      expect(subjects(s, `${r.line}..${top}`)).toEqual(["run_2: web/two.ts", "run_2: web/two-more.ts", "run_3: api/three.ts"]);
      expect(s.git(s.work, "rev-parse", `${top}~3`)).toBe(r.line);
      expect(p.asks).toEqual([top]);
      expect(steps).toEqual([{ tip: top, head: top }]);
      expect(JSON.parse(readFileSync(join(s.runDir, "merge.json"), "utf-8")).sha).toBe(r.line);
      const passes = s.posts.filter((x) => x.path === "/cli/deploys/ship-pass");
      expect(passes.length).toBe(1);
      expect(passes[0].body).toMatchObject({ pushed: top, deploys: [{ name: "convex", target: "backend", ok: true }] });
      expect(passes[0].body.commits.map((c: any) => [c.sha, c.message])).toEqual([
        [r.line, `change: api/holder.ts (run ${RUN})`],
        [s.git(s.work, "rev-parse", `${top}~1`), "run_2: web/two-more.ts (ct-2 (run run_2))"],
        [top, "run_3: api/three.ts (ct-3 (run run_3))"],
      ]);
      expect(s.logged.some((l) => l.startsWith(`landing 3 together on main`) && l.includes("ct-2 (run run_2), ct-3 (run run_3)"))).toBe(true);
      // Each mate's last commit carries its own run, and its start is `count` commits below it.
      expect(s.git(s.work, "log", "-1", "--format=%(trailers:key=Codecast-Run,valueonly)", `${top}~1`)).toBe("run_2");
      expect(s.git(s.work, "log", "-1", "--format=%(trailers:key=Codecast-Run,valueonly)", `${top}~2`)).toBe("");
      expect(onOrigin(s, `refs/heads/land/run_4`)).toBe(four.sha);
      // The mates' own stations: exit 0 on their own commits, no step and no lease of their own.
      const leases = s.posts.filter((x) => x.path === "/cli/repo-lease").length;
      expect(await mateLands(s, two)).toEqual({ code: 0, line: s.git(s.work, "rev-parse", `${top}~1`) });
      expect(await mateLands(s, three)).toEqual({ code: 0, line: top });
      expect(steps.length).toBe(1);
      expect(s.posts.filter((x) => x.path === "/cli/repo-lease").length).toBe(leases);
      expect(onOrigin(s, `refs/heads/land/run_2`)).toBe("");
      expect(onOrigin(s, `refs/heads/land/run_3`)).toBe("");
    } finally { s.done(); }
  }, T);

  test("the longest stack CI passed while its landings waited goes at once, with no CI run; the one after it keeps its place", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]]), three = mate(s, "run_3", [["three.txt", "three\n"]]);
      const p = line(s, [two.place, three.place]);
      const before = s.originMain();
      s.answers["/cli/ci/show"] = (b) => {
        const subject = spawnSync("git", ["log", "-1", "--format=%s", b.sha], { cwd: s.work, encoding: "utf-8" }).stdout.trim();
        return subject === "run_2: two.txt" ? { requests: [{ run_kind: "landing", status: "completed", conclusion: "success" }] } : {};
      };
      expect((await s.land(head, fast)).code).toBe(0);
      expect(p.asks).toEqual([]);
      s.git(s.work, "fetch", "-q", "origin");
      expect(subjects(s, `${before}..origin/main`).at(-1)).toBe("run_2: two.txt");
      expect(subjects(s, `${before}..origin/main`)).not.toContain("run_3: three.txt");
    } finally { s.done(); }
  }, T);

  test("the holder names the commit it lands from before CI until its turn ends, with a CI run or on a pass it had", async () => {
    for (const passedBefore of [false, true]) {
      const s = setup();
      try {
        const head = s.branch("feature.txt", "new\n"), two = mate(s, "run_2", [["two.txt", "two\n"]]);
        const named: string[] = [];
        const top = () => onOrigin(s, `refs/heads/land-top/${RUN}`);
        const p = line(s, [two.place], "success", () => named.push(top()));
        if (passedBefore) s.answers["/cli/ci/show"] = () => ({ requests: [{ run_kind: "landing", status: "completed", conclusion: "success" }] });
        const exec: Exec = (cmd, a, cwd, env) => { if (cmd === "git" && a.includes("push") && a.some((x) => x.endsWith(":main") || x.endsWith(":refs/heads/main"))) named.push(top()); return defaultExec(cmd, a, cwd, env); };
        expect((await s.land(head, { ...fast, exec })).code).toBe(0);
        expect(p.asks.length).toBe(passedBefore ? 0 : 1);
        expect(named.length).toBeGreaterThan(passedBefore ? 0 : 1);
        expect(new Set(named)).toEqual(new Set([s.originMain()]));
        expect(top()).toBe("");
      } finally { s.done(); }
    }
  }, T);

  test("a landing on main already that has not looked yet is not stacked again", async () => {
    const s = setup();
    try {
      const two = mate(s, "run_2", [["two.txt", "two\n"]]), three = mate(s, "run_3", [["three.txt", "three\n"]]);
      const dir = holderClone(s);
      s.write(dir, "other.txt", "other\n"); s.git(dir, "add", "other.txt"); s.git(dir, "commit", "-q", "-m", "other");
      s.git(dir, "fetch", "-q", "origin", two.sha);
      const on = carryCommits(defaultExec, dir, s.git(dir, "rev-parse", "HEAD"), [two.sha], "run_2");
      if (!("tip" in on)) throw new Error("run_2 could not be carried");
      const head = s.branch("feature.txt", "new\n");
      s.git(dir, "push", "-q", "origin", `${on.tip}:main`);
      line(s, [two.place, three.place]);
      expect((await s.land(head, fast)).code).toBe(0);
      s.git(s.work, "fetch", "-q", "origin");
      const landed = subjects(s, `${on.tip}..origin/main`);
      expect(landed.length).toBe(2);
      expect(landed[1]).toBe("run_3: three.txt");
    } finally { s.done(); }
  }, T);

  test("a mate that conflicts with the batch ahead of it stays out and keeps its place; the one behind it still goes", async () => {
    const s = setup();
    try {
      const head = s.branch("shared.txt", s.numbered(40, [5, "holder's"]));
      const two = mate(s, "run_2", [["shared.txt", s.numbered(40, [5, "run_2's"])]]);
      const three = mate(s, "run_3", [["three.txt", "three\n"]]);
      const p = line(s, [two.place, three.place]);
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      const top = s.originMain();
      expect(subjects(s, `${r.line}..${top}`)).toEqual(["run_3: three.txt"]);
      expect(p.asks).toEqual([top]);
      expect(onOrigin(s, `refs/heads/land/run_2`)).toBe(two.sha);
      expect(s.logged.some((l) => l.startsWith("run run_2 stays out of the batch and keeps its place in line: it conflicts with the batch ahead of it in shared.txt"))).toBe(true);
    } finally { s.done(); }
  }, T);

  test("a mate CI still runs on by itself stays out and keeps its place; the one behind it still goes", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]]), three = mate(s, "run_3", [["three.txt", "three\n"]]);
      line(s, [{ ...two.place, note: JSON.stringify({ ...JSON.parse(two.place.note), ci: "running" }) }, three.place]);
      const before = s.originMain();
      expect((await s.land(head, fast)).code).toBe(0);
      s.git(s.work, "fetch", "-q", "origin");
      expect(subjects(s, `${before}..origin/main`)).toContain("run_3: three.txt");
      expect(subjects(s, `${before}..origin/main`)).not.toContain("run_2: two.txt");
    } finally { s.done(); }
  }, T);

  test("a mate whose land/<runId> moved since its note is passed over and keeps its place", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]]);
      const moved = mate(s, "run_2b", [["other.txt", "other\n"]]);
      s.git(s.work, "fetch", "-q", "origin", `refs/heads/land/run_2b`);
      s.git(s.work, "push", "-q", "--force", "origin", `${moved.sha}:refs/heads/land/run_2`);
      const p = line(s, [two.place]);
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(s.originMain()).toBe(r.line);
      expect(p.asks).toEqual([r.line]);
      expect(s.logged.some((l) => l.includes(`origin's land/run_2 is at ${moved.sha.slice(0, 10)}, not the ${two.sha.slice(0, 10)} its note names`))).toBe(true);
    } finally { s.done(); }
  }, T);

  test("with the landing gate off nothing batches: the line is not read and the change lands alone", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]]);
      const p = line(s, [two.place]);
      s.answers["/cli/ci/gate"] = () => ({ on: false, name: null });
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(s.marked(r.line, head)).toBe(true);
      expect(s.originMain()).toBe(r.line);
      expect(p.reads).toEqual([]);
      expect(onOrigin(s, `refs/heads/land/run_2`)).toBe(two.sha);
    } finally { s.done(); }
  }, T);

  test("main moving while CI ran on the batch: the next round stacks the batch again on the new main and CI runs on that top", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"], ["two-b.txt", "b\n"]]);
      let theirs = "";
      const p = line(s, [two.place], "success", (n) => { if (n === 1) theirs = s.advanceMain("other.txt", "theirs\n"); });
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      const top = s.originMain();
      expect(p.asks.length).toBe(2);
      expect(p.asks[1]).toBe(top);
      expect(s.git(s.work, "rev-parse", `${r.line}^`)).toBe(theirs);
      expect(subjects(s, `${r.line}..${top}`)).toEqual(["run_2: two.txt", "run_2: two-b.txt"]);
      expect(subjects(s, `${theirs}..${top}`).filter((m) => m === "change: feature.txt")).toEqual(["change: feature.txt"]);
      expect(await mateLands(s, two)).toEqual({ code: 0, line: top });
    } finally { s.done(); }
  }, T);

  test("steps run for every file the batch changes: only a mate touches the Convex paths, and the step still goes out once from the top", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("web/holder.ts", "holder\n");
      const two = mate(s, "run_2", [["api/two.ts", "export const two = 2\n"]]);
      line(s, [two.place]);
      const tips: string[] = [];
      const r = await s.land(head, { ...fast, runStep: async (_c, _cwd, _l, env) => { tips.push(env!.CAST_SHIP_TIP); return { code: 0, output: "" }; } });
      expect(r.code).toBe(0);
      expect(tips).toEqual([s.originMain()]);
    } finally { s.done(); }
  }, T);

  test("a mate that would set back what main changed since it was built stays out and keeps its place", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      s.advanceMain("a.txt", "changed on main\n");
      // Built on the new main, its commit puts a.txt back as it was before main's change.
      const two = mate(s, "run_2", [["a.txt", "one\n"]]);
      const three = mate(s, "run_3", [["three.txt", "three\n"]]);
      line(s, [two.place, three.place]);
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${r.line}..${s.originMain()}`)).toEqual(["run_3: three.txt"]);
      expect(onOrigin(s, `refs/heads/land/run_2`)).toBe(two.sha);
      expect(s.logged.some((l) => l.startsWith("run run_2 stays out of the batch and keeps its place in line: it would set back what the batch holds in a.txt"))).toBe(true);
    } finally { s.done(); }
  }, T);

  test("a batch takes at most 23 mates, and an invalid note stops it there", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const behind = Array.from({ length: BATCH_MAX }, (_, i) => i + 2);
      const m = behind.map((i) => `run_${i}`).map((run) => mate(s, run, [[`${run}.txt`, `${run}\n`]]));
      line(s, m.map((x) => x.place));
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${r.line}..${s.originMain()}`)).toEqual(behind.slice(0, -1).map((i) => `run_${i}: run_${i}.txt`));
      expect(onOrigin(s, `refs/heads/land/run_${behind.at(-1)}`)).toBe(m.at(-1)!.sha);
    } finally { s.done(); }

    const t = setup();
    try {
      const head = t.branch("feature.txt", "new\n");
      const two = mate(t, "run_2", [["two.txt", "two\n"]]);
      const three = mate(t, "run_3", [["three.txt", "three\n"]]);
      line(t, [two.place, { holder: MATE_HOLDER("f".repeat(40), "run_x"), since: Date.now(), note: "{not json" }, three.place]);
      const r = await t.land(head, fast);
      expect(r.code).toBe(0);
      expect(subjects(t, `${r.line}..${t.originMain()}`)).toEqual(["run_2: two.txt"]);
      expect(onOrigin(t, `refs/heads/land/run_3`)).toBe(three.sha);
    } finally { t.done(); }
  }, T);

  test("the gate is read once: a batch made with it on is judged by CI even if a second read would say off", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]]);
      const p = line(s, [two.place]);
      let gates = 0;
      s.answers["/cli/ci/gate"] = () => (++gates === 1 ? { on: true, name: "acme-ci" } : { on: false, name: null });
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(gates).toBe(1);
      expect(p.asks).toEqual([s.originMain()]);
    } finally { s.done(); }
  }, T);

  test("a later round whose batch changes a dependency file sets the tree up again before the steps", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const head = s.branch("api/holder.ts", "export const holder = 1\n");
      const two = mate(s, "run_2", [["web/two.ts", "two\n"]]);
      const three = mate(s, "run_3", [["package.json", "{\"dependencies\":{\"x\":\"2.0.0\"}}\n"]]);
      const waiting = [two.place];
      line(s, waiting);
      const setups: boolean[] = [];
      const scratch = async (repo: string, at: string) => { const t = await s.scratch(repo, at); return { ...t, setup: async (again?: boolean) => { setups.push(!!again); } }; };
      let runs = 0;
      const r = await s.land(head, { ...fast, scratch, runStep: async () => {
        // Main changes the deployed paths under the first round's step, and run_3 joins the line behind run_2.
        if (++runs === 1) { s.advanceMain("api/main.ts", "export const main = 1\n"); waiting.push(three.place); }
        return { code: 0, output: "" };
      } });
      expect(r.code).toBe(0);
      expect(runs).toBe(2);
      expect(setups).toEqual([false, true]);
      expect(subjects(s, `${r.line}..${s.originMain()}`)).toEqual(["run_2: web/two.ts", "run_3: package.json"]);
    } finally { s.done(); }
  }, T);

  test("a mate that stops waiting after it was stacked goes out of the batch before the push, and CI runs again on the new top", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]]);
      const waiting = [two.place];
      const p = line(s, waiting, "success", (n) => { if (n === 1) { s.git(s.work, "push", "-q", "origin", "--delete", "land/run_2"); waiting.length = 0; } });
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(s.originMain()).toBe(r.line);
      expect(p.asks.length).toBe(2);
      expect(p.asks[1]).toBe(r.line);
      expect(s.logged.some((l) => l.startsWith("run run_2 stopped waiting after it was stacked"))).toBe(true);
    } finally { s.done(); }
  }, T);

  for (const same of [true, false]) {
    test(`a stacked mate whose run waits on another commit by then ${same ? "lands when it is the same change rebased, with no second CI run" : "goes out of the batch when it dropped part of the change"}`, async () => {
      const s = setup();
      try {
        s.advanceMain("two.txt", "a\nb\nc\nd\ne\nf\ng\nh\n");
        const old = s.originMain();
        const head = s.branch("feature.txt", "new\n");
        const two = mate(s, "run_2", [["two.txt", "A\nb\nc\nd\ne\nf\ng\nH\n"]]);
        const waiting = [two.place];
        s.advanceMain("other.txt", "main moved\n");
        const p = line(s, waiting, "success", (n) => {
          if (n > 1) return;
          const dir = holderClone(s);
          if (!same) s.git(dir, "checkout", "-q", "--detach", old);
          s.write(dir, "two.txt", same ? "A\nb\nc\nd\ne\nf\ng\nH\n" : "A\nb\nc\nd\ne\nf\ng\nh\n");
          s.git(dir, "commit", "-qam", "run_2: two.txt");
          s.git(dir, "push", "-q", "--force", "origin", "HEAD:refs/heads/land/run_2");
          if (!same) waiting.length = 0;
        });
        const r = await s.land(head, fast);
        expect(r.code).toBe(0);
        expect(subjects(s, `${old}..${s.originMain()}`).includes("run_2: two.txt")).toBe(same);
        expect(p.asks.length).toBe(same ? 1 : 2);
      } finally { s.done(); }
    }, T);
  }
  test("each mate is asked before the push: one whose change may not land goes out of the batch, and the rest land", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]]);
      const three = mate(s, "run_3", [["three.txt", "three\n"]]);
      line(s, [two.place, three.place]);
      s.answers["/cli/workflow-runs/ask-landing"] = (b) => (b.going && b.run_id === "run_2" ? { refused: "its change may not land now" } : { refused: null, mark: b.run_id === RUN ? 11 : 13 });
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${r.line}..${s.originMain()}`)).toEqual(["run_3: three.txt"]);
      expect(onOrigin(s, "refs/heads/land/run_2")).toBe(two.sha);
      expect(s.logged).toContain("run run_2 stays out of the batch: its change may not land now");
      // The first round's marks are taken back before the batch is made again.
      expect(s.posts.filter((p) => p.path === "/cli/workflow-runs/ask-landing").map((p) => [p.body.run_id, p.body.head_sha, p.body.going])).toEqual([
        [RUN, head, true], ["run_2", two.sha, true], ["run_3", three.sha, true], [RUN, head, false], ["run_3", three.sha, false],
        [RUN, head, true], ["run_3", three.sha, true],
      ]);
      expect(s.posts.filter((p) => p.path === "/cli/workflow-runs/ask-landing" && !p.body.going).map((p) => p.body.mark)).toEqual([11, 13]);
    } finally { s.done(); }
  }, T);

  test("a batch with no deploy step still writes one ship pass naming every landing it carried", async () => {
    const s = setup();
    try {
      const head = s.branch("web/holder.ts", "holder\n");
      const two = mate(s, "run_2", [["web/two.ts", "two\n"]], "ct-2");
      line(s, [two.place]);
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      const passes = s.posts.filter((x) => x.path === "/cli/deploys/ship-pass");
      expect(passes.length).toBe(1);
      expect(passes[0].body).toMatchObject({ pushed: s.originMain(), deploys: [] });
      expect(passes[0].body.commits.map((c: any) => c.message)).toEqual([`change: web/holder.ts (run ${RUN})`, "run_2: web/two.ts (ct-2 (run run_2))"]);
    } finally { s.done(); }
  }, T);

  test("a step that fails on a batch names the batch's landings, and one that went out is sent again from main when the landing fails after it", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const main = s.main();
      const head = s.branch("web/holder.ts", "holder\n");
      const two = mate(s, "run_2", [["api/two.ts", "export const two = 2\n"]]);
      line(s, [two.place]);
      const failed = await s.land(head, { ...fast, runStep: async () => ({ code: 1, output: "bundle failed" }) });
      expect(failed.code).toBe(2);
      expect(failed.line).toContain(`before-merge step convex failed (exit 1) (on a batch of 2 landings: run ${RUN}, run run_2; it may be another landing's)`);
      expect(s.originMain()).toBe(main);

      // The step goes out from the batch's top, then the lease is found lost before the push: nothing lands, and the
      // step goes out again from main once the lease is taken back.
      let renews = 0;
      s.answers["/cli/repo-lease"] = (b) => b.op === "release" ? { released: true }
        : b.op === "renew" && ++renews >= 2 ? { held: false, holder: "someone else", since: 0, expires_at: 0 } : held();
      const tips: string[] = [];
      const r = await s.land(head, { ...fast, runStep: async (_c, _cwd, _l, env) => { tips.push(env!.CAST_SHIP_TIP); return { code: 0, output: "" }; } });
      expect(r.code).toBe(2);
      expect(r.line).toContain("nothing merged, so backend went out again from main");
      expect(s.originMain()).toBe(main);
      expect(tips.length).toBe(2);
      expect(tips[0]).not.toBe(main);
      expect(tips[1]).toBe(main);
      expect(s.git(s.work, "log", "-1", "--format=%s", tips[0])).toBe("run_2: api/two.ts");
    } finally { s.done(); }
  }, T);
});
