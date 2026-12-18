import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "../proc.js";
import { T, setup } from "./mergeStation.testkit";
import { defaultExec, type Exec } from "../lineMerge";
import { withRunTrailer } from "./landBatch";

// The waiting half of Land as a merge queue (landBatch.ts): a `cast ship land` that waits in line leaves its head on
// land/<runId> and a note naming it, and stops waiting when a holder ahead landed it (its Codecast-Run trailer on main:
// exit 0, merge.json, no before-merge step) or left it a red marker on land-red/<runId> (exit 7 with the brief). With
// no holder batching, it lands its own change as before, carrying the trailer.

delete process.env.task_id;

type Setup = ReturnType<typeof setup>;
const RUN = "run_1";
const fast = { line: { pollMs: 20, checkMs: 0 } };
const inLine = { held: false, holder: "the landing of 0123456789 (run run_0) on host-2", since: Date.now(), expires_at: Date.now() + 600_000, position: 2 };
const held = () => ({ held: true, expires_at: Date.now() + 600_000 });

const onOrigin = (s: Setup, ref: string) => spawnSync("git", ["--git-dir", s.origin, "rev-parse", "-q", "--verify", ref], { encoding: "utf-8" }).stdout.trim();

/** A clone on another machine, as a holder's Land works in. */
let clones = 0;
function holderClone(s: Setup): string {
  const dir = join(s.root, `holder-${clones++}`);
  s.git(s.root, "clone", "-q", s.origin, dir);
  for (const [k, v] of [["user.name", "Holder"], ["user.email", "holder@example.com"]]) s.git(dir, "config", k, v);
  return dir;
}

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
  s.git(dir, "push", "-q", "origin", `${sha}:refs/heads/holder-stack-${clones}`);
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
        expect(JSON.parse(ask.note!)).toEqual({ v: 1, run: RUN, branch: `land/${RUN}`, sha: head });
        expect(ask.branch).toBe(head);
      }
      expect(seen.length).toBe(4);
      expect(onOrigin(s, `refs/heads/land/${RUN}`)).toBe("");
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
        if (body.op !== "take") return body.op === "release" ? { released: true } : held();
        if (++takes === 3) redMarker(s, holderStacks(s), brief);
        return inLine;
      };
      const r = await s.land(head, fast);
      expect(r).toEqual({ code: 7, line: brief });
      expect(s.originMain()).toBe(main);
      expect(onOrigin(s, `refs/heads/land-red/${RUN}`)).toBe("");
      expect(onOrigin(s, `refs/heads/land/${RUN}`)).toBe("");
      expect(s.posts.filter((p) => p.path === "/cli/repo-lease").at(-1)!.body.op).toBe("release");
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
  const MATE_HOLDER = (sha: string, run: string) => `the landing of ${sha.slice(0, 10)} (run ${run}) on host-${run}`;
  /** A landing waiting in line: its commits on a branch off main, pushed to land/<run>, and its place with its note. */
  function mate(s: Setup, run: string, commits: Array<[string, string]>, task?: string) {
    const dir = holderClone(s);
    for (const [file, text] of commits) {
      s.write(dir, file, text);
      s.git(dir, "add", file);
      s.git(dir, "commit", "-q", "-m", `${run}: ${file}`);
    }
    const sha = s.git(dir, "rev-parse", "HEAD");
    s.git(dir, "push", "-q", "origin", `${sha}:refs/heads/land/${run}`);
    return { run, sha, count: commits.length, place: { holder: MATE_HOLDER(sha, run), since: Date.now(), note: JSON.stringify({ v: 1, run, ...(task ? { task } : {}), branch: `land/${run}`, sha }) } };
  }
  /** The line as the holder reads it, and a pool that passes every run (or fails, given "failure"). */
  function line(s: Setup, waiting: Array<{ holder: string; since: number; note?: string }>, conclusion = "success", onRequest?: (n: number) => void) {
    const asks: string[] = [];
    const reads: number[] = [];
    s.answers["/cli/ci/gate"] = () => ({ on: true, name: "acme-ci" });
    s.answers["/cli/repo-lease/history"] = () => { reads.push(1); return { repository: "o/r", holder: null, waiting, grants: [] }; };
    s.answers["/cli/ci/request"] = (b) => { asks.push(b.sha); onRequest?.(asks.length); return { status: "completed", conclusion }; };
    s.answers["/cli/ci/show"] = () => ({ requests: [], runs: conclusion === "failure" ? [{ kind: "runner", run_kind: "landing", name: "acme-ci", status: "completed", conclusion: "failure", started_at: asks.length, jobs: [{ name: "test-cli", conclusion: "failure", failing: [] }] }] : [] });
    return { asks, reads };
  }
  /** A mate's own station after the holder pushed: it finds its trailer on main before asking the line. */
  async function mateLands(s: Setup, m: { run: string; sha: string }) {
    s.git(s.work, "fetch", "-q", "origin", `refs/heads/land/${m.run}`);
    const runDir = join(s.root, `run-${m.run}`);
    mkdirSync(runDir, { recursive: true });
    return s.land(m.sha, { ...fast, runId: m.run, runDir });
  }
  const subjects = (s: Setup, range: string) => s.git(s.work, "log", "--reverse", "--format=%s", range).split("\n").filter(Boolean);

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

  test("a batch takes at most 3 mates, and an invalid note stops it there", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const m = ["run_2", "run_3", "run_4", "run_5"].map((run) => mate(s, run, [[`${run}.txt`, `${run}\n`]]));
      line(s, m.map((x) => x.place));
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${r.line}..${s.originMain()}`)).toEqual(["run_2: run_2.txt", "run_3: run_3.txt", "run_4: run_4.txt"]);
      expect(onOrigin(s, `refs/heads/land/run_5`)).toBe(m[3].sha);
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
  // ── A red batch split (step 3, landSplit.ts) ──
  type Has = (file: string) => boolean;
  /** A pool that fails a run on any commit `red` picks (on the test `test` names), ends one `infra` picks without a
   *  verdict, and leaves one `queued` picks queued. A commit `passedBefore` picks shows a pass before any request; one
   *  `stale` picks holds an earlier verdict, given back to a request that does not ask again. Main's own run of `mainRed`
   *  fails the same test. Every request and its sha is kept. */
  function pool(s: Setup, o: { red: (has: Has) => boolean; test?: (has: Has) => string; infra?: (has: Has) => boolean; queued?: (has: Has) => boolean;
    passedBefore?: (has: Has, sha: string) => boolean; stale?: (has: Has) => string | undefined; mainRed?: string }) {
    const verdict = new Map<string, string>();
    const asks: Array<{ sha: string; again: boolean }> = [];
    const hasAt = (sha: string) => hasIn(s, sha);
    const job = (sha: string) => ({ name: "test-cli", conclusion: "failure", failing: [{ file: "src/x.test.ts", test: o.test?.(hasAt(sha)) ?? "breaks" }] });
    const run = (sha: string, conclusion: string, kind = "landing") => ({ kind: "runner", run_kind: kind, name: "acme-ci", status: "completed", conclusion, started_at: asks.length, url: `https://ci/${sha.slice(0, 7)}`, jobs: conclusion === "failure" ? [job(sha)] : [] });
    s.answers["/cli/ci/request"] = (b) => {
      asks.push({ sha: b.sha, again: !!b.again });
      const has = hasAt(b.sha);
      const old = o.stale?.(has);
      if (old && !b.again && !verdict.has(b.sha)) return { status: "completed", conclusion: old };
      if (o.queued?.(has)) return { status: "queued", conclusion: null };
      const conclusion = o.infra?.(has) ? "infra" : o.red(has) ? "failure" : "success";
      verdict.set(b.sha, conclusion);
      return { status: "completed", conclusion };
    };
    s.answers["/cli/ci/show"] = (b) => {
      const has = hasAt(b.sha);
      const v = verdict.get(b.sha) ?? (o.passedBefore?.(has, b.sha) ? "success" : undefined);
      const old = verdict.has(b.sha) ? undefined : o.stale?.(has);
      return {
        requests: [...(o.queued?.(has) ? [{ run_kind: "landing", status: "queued" }] : []), ...(old ? [{ run_kind: "landing", status: "completed", conclusion: old }] : [])],
        runs: [...(v ? [run(b.sha, v)] : []), ...(b.sha === o.mainRed ? [run(b.sha, "failure", "main")] : [])],
      };
    };
    return { get asks() { return asks.map((a) => a.sha); }, calls: asks };
  }
  /** Whether `sha`'s tree holds a file: on origin, or in the station's own tree, before a commit is pushed. */
  const hasIn = (s: Setup, sha: string): Has => (file) => [["--git-dir", s.origin], ["-C", s.work]].some((g) => spawnSync("git", [...g, "cat-file", "-e", `${sha}:${file}`]).status === 0);
  /** Three in line: the holder, run_2 and run_3, whose change CI finds red. */
  function three(s: Setup, files = { holder: "feature.txt", two: "two.txt", three: "three.txt" }) {
    const main = s.main();
    const head = s.branch(files.holder, "new\n");
    const two = mate(s, "run_2", [[files.two, "two\n"]], "ct-2");
    const thr = mate(s, "run_3", [[files.three, "three\n"]], "ct-3");
    line(s, [two.place, thr.place]);
    return { main, head, two, three: thr, isTwo: (has: Has) => has(files.two) && !has(files.three), isThree: (has: Has) => has(files.three) };
  }
  const blockers = (s: Setup) => s.casts().filter((c) => c[1] === "comment" && c.at(-1) === "blocker").map((c) => c[2]);

  test("red on the top of four: CI runs on each shorter stack at once, main takes the holder and the first mate, the third gets the brief, the fourth keeps its place", async () => {
    const s = setup();
    try {
      const main = s.main();
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]], "ct-2");
      const three = mate(s, "run_3", [["three.txt", "three\n"]], "ct-3");
      const four = mate(s, "run_4", [["four.txt", "four\n"]], "ct-4");
      line(s, [two.place, three.place, four.place]);
      const p = pool(s, { red: (has) => has("three.txt") });
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(s.marked(r.line, head)).toBe(true);
      expect(subjects(s, `${main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt"]);
      // The top twice (once more for a flake), then the first 1, 2 and 3 at once.
      expect(p.asks.length).toBe(5);
      expect(p.asks[0]).toBe(p.asks[1]);
      expect(new Set(p.asks.slice(2)).size).toBe(3);
      // run_3's brief sits on its own stacked commit, for its station to read; run_4 gets nothing.
      const marker = onOrigin(s, "refs/heads/land-red/run_3");
      expect(marker).not.toBe("");
      s.git(s.work, "fetch", "-q", "origin", "refs/heads/land-red/run_3");
      expect(s.git(s.work, "log", "-1", "--format=%(trailers:key=Codecast-Run,valueonly)", `${marker}^`)).toBe("run_3");
      expect(s.git(s.work, "log", "-1", "--format=%B", marker)).toContain(`then on this change stacked on the first 2 (run ${RUN}, ct-2 (run run_2)), https://ci/`);
      expect(blockers(s)).toEqual(["ct-3"]);
      expect(onOrigin(s, "refs/heads/land/run_4")).toBe(four.sha);
      expect(onOrigin(s, "refs/heads/land-red/run_4")).toBe("");
      for (const n of [1, 2, 3]) expect(onOrigin(s, `refs/heads/land-probe/${RUN}/${n}`)).toBe("");
      expect(s.logged.some((l) => l.startsWith("ct-3 (run run_3) is the first red in the batch"))).toBe(true);

      // run_2 lands by its trailer; run_3's own station reads the brief and exits 7 without the lease.
      expect((await mateLands(s, two)).code).toBe(0);
      const leases = s.posts.filter((x) => x.path === "/cli/repo-lease").length;
      process.env.task_id = "ct-3";
      const red = await mateLands(s, three).finally(() => { delete process.env.task_id; });
      expect(red.code).toBe(7);
      expect(blockers(s)).toEqual(["ct-3"]);
      expect(red.line).toContain("while those were green, so they land without it");
      expect(s.posts.filter((x) => x.path === "/cli/repo-lease").length).toBe(leases);
      expect(onOrigin(s, "refs/heads/land-red/run_3")).toBe("");
    } finally { s.done(); }
  }, T);

  test("the holder itself red: exit 7 with the brief of CI on it alone, and every mate keeps its place", async () => {
    const s = setup();
    try {
      const main = s.main();
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]], "ct-2");
      line(s, [two.place]);
      const p = pool(s, { red: (has) => has("feature.txt") });
      const r = await s.land(head, fast);
      expect(r.code).toBe(7);
      expect(r.line).toContain("then on this change alone, https://ci/");
      expect(r.line).toContain("src/x.test.ts  breaks");
      expect(p.asks.length).toBe(3);
      expect(s.originMain()).toBe(main);
      expect(onOrigin(s, "refs/heads/land/run_2")).toBe(two.sha);
      expect(onOrigin(s, "refs/heads/land-red/run_2")).toBe("");
      expect(blockers(s)).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("a shorter stack CI gives no verdict on blames nobody: the green one below it lands, and no marker is left", async () => {
    const s = setup();
    try {
      const main = s.main();
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]], "ct-2");
      const three = mate(s, "run_3", [["three.txt", "three\n"]], "ct-3");
      line(s, [two.place, three.place]);
      pool(s, { red: (has) => has("three.txt"), infra: (has) => has("two.txt") && !has("three.txt") });
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${main}..${s.originMain()}`)).toEqual(["change: feature.txt"]);
      expect(s.logged.some((l) => l.includes("gave no verdict on the first 2 of the batch") && l.includes("no landing is blamed, and the first 1"))).toBe(true);
      expect(onOrigin(s, "refs/heads/land-red/run_2")).toBe("");
      expect(onOrigin(s, "refs/heads/land-red/run_3")).toBe("");
      expect(onOrigin(s, "refs/heads/land/run_2")).toBe(two.sha);
      expect(onOrigin(s, "refs/heads/land/run_3")).toBe(three.sha);
      expect(blockers(s)).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("a mate whose red verdict a batch ahead left for it stays out of the next batch", async () => {
    const s = setup();
    try {
      const main = s.main();
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]], "ct-2");
      const three = mate(s, "run_3", [["three.txt", "three\n"]]);
      s.git(s.root, "--git-dir", s.origin, "update-ref", "refs/heads/land-red/run_2", two.sha);
      line(s, [two.place, three.place]);
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_3: three.txt"]);
      expect(s.logged).toContain("ct-2 has CI's red verdict waiting for it, so it stays out of the batch");
    } finally { s.done(); }
  }, T);

  test("red only where main is red blames nobody: the holder lands alone and its mate keeps its place", async () => {
    const s = setup();
    try {
      const main = s.main();
      const head = s.branch("feature.txt", "new\n");
      const two = mate(s, "run_2", [["two.txt", "two\n"]], "ct-2");
      line(s, [two.place]);
      pool(s, { red: (has) => has("two.txt"), mainRed: main });
      const r = await s.land(head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${main}..${s.originMain()}`)).toEqual(["change: feature.txt"]);
      expect(s.logged.some((l) => l.includes(`only where main at ${main.slice(0, 10)} fails too; no landing is blamed`))).toBe(true);
      expect(onOrigin(s, "refs/heads/land-red/run_2")).toBe("");
      expect(onOrigin(s, "refs/heads/land/run_2")).toBe(two.sha);
      expect(blockers(s)).toEqual([]);
    } finally { s.done(); }
  }, T);
  test("a stack CI already passed counts as passed without a run, the holder's tip before its trailer included", async () => {
    const s = setup();
    try {
      const w = three(s);
      const p = pool(s, { red: w.isThree, passedBefore: (has, sha) => sha === w.head || w.isTwo(has) });
      const r = await s.land(w.head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt"]);
      // The top twice and nothing else: both shorter stacks were passed already.
      expect(p.asks.length).toBe(2);
      expect(p.asks[0]).toBe(p.asks[1]);
      expect(onOrigin(s, "refs/heads/land-red/run_3")).not.toBe("");
    } finally { s.done(); }
  }, T);

  test("a split with a before-merge step runs it from the kept stack, never the red top", async () => {
    const s = setup();
    try {
      s.profile("deploy");
      const w = three(s, { holder: "web/holder.ts", two: "api/two.ts", three: "api/three.ts" });
      pool(s, { red: w.isThree });
      const steps: Array<{ tip: string; head: string }> = [];
      const r = await s.land(w.head, { ...fast, runStep: async (_c, cwd, _l, env) => { steps.push({ tip: env!.CAST_SHIP_TIP, head: s.git(cwd, "rev-parse", "HEAD") }); return { code: 0, output: "" }; } });
      expect(r.code).toBe(0);
      const top = s.originMain();
      expect(subjects(s, `${w.main}..${top}`)).toEqual(["change: web/holder.ts", "run_2: api/two.ts"]);
      expect(steps).toEqual([{ tip: top, head: top }]);
      expect(hasIn(s, top)("api/three.ts")).toBe(false);
    } finally { s.done(); }
  }, T);

  test("the probes share CI's budget: one still queued when it runs out blames nobody, and the green stack below it lands", async () => {
    const s = setup();
    try {
      const w = three(s);
      pool(s, { red: w.isThree, queued: w.isTwo });
      let t = 0;
      const r = await s.land(w.head, { ...fast, landingCi: { budgetMs: 60_000, now: () => t, sleep: async (ms) => { t += ms; } } });
      expect(r.code).toBe(0);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt"]);
      expect(s.logged.some((l) => l.includes("gave no verdict on the first 2 of the batch") && l.includes("did not answer within 1 min"))).toBe(true);
      expect(onOrigin(s, "refs/heads/land-red/run_2")).toBe("");
      expect(onOrigin(s, "refs/heads/land-red/run_3")).toBe("");
      expect(blockers(s)).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("a shorter stack red on other tests than the top's blames nobody: a flake there is no verdict", async () => {
    const s = setup();
    try {
      const w = three(s);
      pool(s, { red: (has) => has("two.txt"), test: (has) => (has("three.txt") ? "breaks" : "flaky") });
      const r = await s.land(w.head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt"]);
      expect(s.logged.some((l) => l.includes("on other tests than the batch's top; no landing is blamed"))).toBe(true);
      expect(onOrigin(s, "refs/heads/land-red/run_2")).toBe("");
      expect(blockers(s)).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("a probe whose stack holds an earlier verdict asks CI again rather than reusing it", async () => {
    const s = setup();
    try {
      const w = three(s);
      const p = pool(s, { red: w.isThree, stale: (has) => (w.isTwo(has) ? "infra" : undefined) });
      const r = await s.land(w.head, fast);
      expect(r.code).toBe(0);
      expect(subjects(s, `${w.main}..${s.originMain()}`)).toEqual(["change: feature.txt", "run_2: two.txt"]);
      const two = p.calls.filter((c) => w.isTwo(hasIn(s, c.sha)));
      expect(two).toEqual([{ sha: two[0].sha, again: true }]);
      expect(onOrigin(s, "refs/heads/land-red/run_3")).not.toBe("");
    } finally { s.done(); }
  }, T);

  test("a checkout that fails refuses before any step or marker: the batch's top, or the stack the split keeps", async () => {
    for (const failing of ["top", "kept"] as const) {
      const s = setup();
      try {
        s.profile("deploy");
        const w = three(s, { holder: "api/holder.ts", two: "two.txt", three: "three.txt" });
        const p = pool(s, { red: w.isThree });
        const refuses = (sha: string) => (failing === "top" ? w.isThree : w.isTwo)(hasIn(s, sha));
        const exec: Exec = (cmd, args, cwd, env) => (cmd === "git" && args[0] === "checkout" && args.includes("--detach") && refuses(args.at(-1)!)
          ? { status: 1, stdout: "", stderr: "fatal: simulated" } : s.exec(cmd, args, cwd, env));
        let steps = 0;
        const r = await s.land(w.head, { ...fast, exec, runStep: async () => { steps++; return { code: 0, output: "" }; } });
        expect(r.code).toBe(2);
        expect(r.line).toContain(failing === "top" ? "could not check out the batch's top" : "the batch's longest green stack");
        expect(steps).toBe(0);
        expect(s.originMain()).toBe(w.main);
        expect(onOrigin(s, "refs/heads/land-red/run_3")).toBe("");
        if (failing === "top") expect(p.asks.length).toBe(0);
      } finally { s.done(); }
    }
  }, T);
});
