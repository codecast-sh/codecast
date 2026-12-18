import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "../proc.js";
import { T, setup } from "./mergeStation.testkit";
import { defaultExec } from "../lineMerge";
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
