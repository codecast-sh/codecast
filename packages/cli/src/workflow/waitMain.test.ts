import { describe, expect, test } from "bun:test";
import type { Exec } from "../lineMerge";
import { spoken, waitForMain } from "./waitMain";

type FakeRun = { id: number; name: string; status: string; conclusion: string | null; sha?: string; event?: string };

/** git and gh as a repository on GitHub would answer, from a script: each look at main reads the next state. A state's
 *  `under` is main's first-parent history below its head; a run's `sha` puts it on one of those commits. */
function fakeRepo(states: Array<{ head: string; under?: string[]; runs: FakeRun[] }>, jobs: Record<number, Array<{ name: string; conclusion: string }>> = {}, people: Record<string, number> = {}) {
  let look = -1;
  const exec: Exec = (cmd, args) => {
    if (cmd === "git" && args[0] === "ls-remote") {
      look = Math.min(look + 1, states.length - 1);
      return { status: 0, stdout: `${states[look].head}\trefs/heads/main\n`, stderr: "" };
    }
    // A commit is the release workflow's bump unless `people` names it: a person's, committed at that time (in seconds).
    if (cmd === "git" && args[0] === "log") {
      const sha = args[args.length - 1];
      return { status: 0, stdout: sha in people ? `Ana\x1fAna\x1f${people[sha]}` : "github-actions[bot]\x1fgithub-actions[bot]\x1f0", stderr: "" };
    }
    // No .codecast/ci.toml: GitHub's runs are its CI.
    if (cmd === "git" && args[0] === "ls-tree") return { status: 0, stdout: "", stderr: "" };
    if (cmd === "git" && args[0] === "rev-list") return { status: 0, stdout: [states[look].head, ...(states[look].under ?? [])].join("\n"), stderr: "" };
    if (cmd === "gh" && args[0] === "run" && args[1] === "list" && args.includes("--event")) return { status: 0, stdout: JSON.stringify([{ workflowName: "CI" }, { workflowName: "Lint" }]), stderr: "" };
    if (cmd === "gh" && args[0] === "run" && args[1] === "list") {
      const s = states[look];
      return { status: 0, stdout: JSON.stringify([...s.runs.map((r) => ({ databaseId: r.id, workflowName: r.name, headSha: r.sha ?? s.head, status: r.status, conclusion: r.conclusion, event: r.event ?? "push" })), { databaseId: 1, workflowName: "CI", headSha: "older", status: "completed", conclusion: "failure", event: "push" }]), stderr: "" };
    }
    if (cmd === "gh" && args[0] === "run" && args[1] === "view") return { status: 0, stdout: JSON.stringify({ jobs: jobs[Number(args[2])] ?? [] }), stderr: "" };
    throw new Error(`unexpected ${cmd} ${args.join(" ")}`);
  };
  let t = 0;
  return { exec, now: () => t, sleep: async (ms: number) => { t += ms; } };
}

const RED = (head: string) => ({ head, runs: [{ id: 10, name: "CI", status: "completed", conclusion: "failure" }, { id: 11, name: "Deploy", status: "completed", conclusion: "success" }] });
const GREEN = (head: string) => ({ head, runs: [{ id: 20, name: "CI", status: "completed", conclusion: "success" }, { id: 21, name: "Lint", status: "completed", conclusion: "skipped" }] });
const RUNNING = (head: string) => ({ head, runs: [{ id: 30, name: "CI", status: "in_progress", conclusion: null }] });

describe("waitForMain", () => {
  test("waits through red and a running fix, saying how long against the deadline, and ends when main's head is green", async () => {
    const repo = fakeRepo([RED("aaaaaaaaaaaa"), RUNNING("bbbbbbbbbbbb"), GREEN("bbbbbbbbbbbb")]);
    const said: string[] = [];
    const r = await waitForMain({ cwd: ".", base: "main", deadlineMs: 4 * 3600_000, intervalMs: 60_000, ...repo, say: (l) => said.push(l) });
    expect(r).toEqual({ ok: true, line: "Main CI is green at bbbbbbbbbb." });
    expect(said).toEqual([
      "Waiting for main CI to go green (red since aaaaaaaaaa; 0s of 4h)",
      "Waiting for main CI to go green (red since aaaaaaaaaa; 1m of 4h)",
    ]);
  });

  test("a person's head with no CI run yet is not green, even over a green parent", async () => {
    const parent = { id: 9, name: "CI", status: "completed", conclusion: "success", sha: "c0c0c0c0c0c0" };
    const repo = fakeRepo([{ head: "cccccccccccc", under: ["c0c0c0c0c0c0"], runs: [parent] }, GREEN("cccccccccccc")], {}, { cccccccccccc: 0 });
    const said: string[] = [];
    expect((await waitForMain({ cwd: ".", base: "main", deadlineMs: 3600_000, intervalMs: 60_000, ...repo, say: (l) => said.push(l) })).ok).toBe(true);
    expect(said).toEqual(["Waiting for main CI to go green (no CI run yet at cccccccccc; 0s of 1h)"]);
  });

  // A CLI release pushes its version bump with the workflow's token, which starts no workflow: the bump never gets CI,
  // and the release's own dispatched workflows are not CI (ct-102798 waited 54m, ct-102786 67m on such heads).
  test("a head CI never runs on is judged by the newest commit under it that CI ran on; dispatched release workflows are not CI", async () => {
    const bump = "b0b0b0b0b0b0";
    const repo = fakeRepo([{ head: bump, under: ["a1a1a1a1a1a1", "a2a2a2a2a2a2"], runs: [
      { id: 40, name: "CI", status: "completed", conclusion: "success", sha: "a1a1a1a1a1a1" },
      { id: 41, name: "Cut signed CLI release", status: "in_progress", conclusion: null, sha: "a1a1a1a1a1a1", event: "workflow_dispatch" },
      { id: 42, name: "Finalize pre-uploaded CLI release", status: "in_progress", conclusion: null, sha: "a1a1a1a1a1a1", event: "workflow_dispatch" },
    ] }]);
    const r = await waitForMain({ cwd: ".", base: "main", deadlineMs: 3600_000, intervalMs: 60_000, ...repo });
    expect(r).toEqual({ ok: true, line: "Main CI is green at a1a1a1a1a1: main's head b0b0b0b0b0 has no CI run, so the newest commit under it that CI ran on is judged." });
  });

  test("while CI runs on the commit judged in place of a head with none, the progress line names both", async () => {
    const repo = fakeRepo([
      { head: "c3c3c3c3c3c3", under: ["c2c2c2c2c2c2", "c1c1c1c1c1c1"], runs: [{ id: 50, name: "CI", status: "in_progress", conclusion: null, sha: "c1c1c1c1c1c1" }, { id: 51, name: "Deploy", status: "completed", conclusion: "failure", sha: "c3c3c3c3c3c3" }] },
      { head: "c3c3c3c3c3c3", under: ["c2c2c2c2c2c2", "c1c1c1c1c1c1"], runs: [{ id: 50, name: "CI", status: "completed", conclusion: "success", sha: "c1c1c1c1c1c1" }] },
    ]);
    const said: string[] = [];
    const r = await waitForMain({ cwd: ".", base: "main", deadlineMs: 3600_000, intervalMs: 60_000, ...repo, say: (l) => said.push(l) });
    expect(said).toEqual(["Waiting for main CI to go green (CI running at c1c1c1c1c1; main's 2 newest commits, up to c3c3c3c3c3, have no CI run; 0s of 1h)"]);
    expect(r.ok).toBe(true);
  });

  // A person's push that CI has not registered a run for yet is not judged by its parent (verifier, round 6).
  test("a person's fresh commit with no run yet keeps the wait on it; once it is old enough with none, its parent judges", async () => {
    const fresh = fakeRepo([
      { head: "e2e2e2e2e2e2", under: ["e1e1e1e1e1e1"], runs: [{ id: 70, name: "CI", status: "completed", conclusion: "success", sha: "e1e1e1e1e1e1" }] },
      { head: "e2e2e2e2e2e2", under: ["e1e1e1e1e1e1"], runs: [{ id: 71, name: "CI", status: "completed", conclusion: "success" }, { id: 70, name: "CI", status: "completed", conclusion: "success", sha: "e1e1e1e1e1e1" }] },
    ], {}, { e2e2e2e2e2e2: 0 });
    const said: string[] = [];
    const r = await waitForMain({ cwd: ".", base: "main", deadlineMs: 3600_000, intervalMs: 60_000, ...fresh, say: (l) => said.push(l) });
    expect(said).toEqual(["Waiting for main CI to go green (no CI run yet at e2e2e2e2e2; 0s of 1h)"]);
    expect(r.line).toBe("Main CI is green at e2e2e2e2e2.");
    const stale = fakeRepo([{ head: "e2e2e2e2e2e2", under: ["e1e1e1e1e1e1"], runs: [{ id: 70, name: "CI", status: "completed", conclusion: "success", sha: "e1e1e1e1e1e1" }] }], {}, { e2e2e2e2e2e2: -3600 });
    expect((await waitForMain({ cwd: ".", base: "main", deadlineMs: 3600_000, intervalMs: 60_000, ...stale })).line).toStartWith("Main CI is green at e1e1e1e1e1: main's head e2e2e2e2e2 has no CI run");
  });

  test("a run ci.yml's concurrency cancelled does not judge its commit", async () => {
    const repo = fakeRepo([{ head: "d2d2d2d2d2d2", under: ["d1d1d1d1d1d1"], runs: [{ id: 60, name: "CI", status: "completed", conclusion: "cancelled" }, { id: 61, name: "CI", status: "completed", conclusion: "success", sha: "d1d1d1d1d1d1" }] }]);
    expect((await waitForMain({ cwd: ".", base: "main", deadlineMs: 3600_000, intervalMs: 60_000, ...repo })).line).toBe("Main CI is green at d1d1d1d1d1: main's head d2d2d2d2d2 has no CI run, so the newest commit under it that CI ran on is judged.");
  });

  test("past the deadline it fails, naming main's red jobs", async () => {
    const repo = fakeRepo([RED("dddddddddddd")], { 10: [{ name: "test-cli", conclusion: "failure" }, { name: "test-web", conclusion: "success" }, { name: "typecheck", conclusion: "timed_out" }] });
    const r = await waitForMain({ cwd: ".", base: "main", deadlineMs: 4 * 3600_000, intervalMs: 600_000, ...repo });
    expect(r).toEqual({ ok: false, line: "Main CI stayed red for 4h (red since dddddddddd), at dddddddddd: CI: test-cli, CI: typecheck." });
  });

  // A newer CLI takes the wait over between polls (stationReexec.ts): it hands over where the wait began and the red head.
  test("between polls it hands its place to a newer CLI, and a wait resumed from one keeps its deadline", async () => {
    const handed: unknown[] = [];
    const repo = fakeRepo([RED("eeeeeeeeeeee"), GREEN("ffffffffffff")]);
    await waitForMain({ cwd: ".", base: "main", deadlineMs: 3600_000, intervalMs: 60_000, ...repo, cli: { resumed: () => null, between: async (p) => { handed.push(p); } } });
    expect(handed).toEqual([{ start: 0, redSince: "eeeeeeeeeeee" }]);
    const resumed = fakeRepo([RED("eeeeeeeeeeee")]);
    const r = await waitForMain({ cwd: ".", base: "main", deadlineMs: 3600_000, intervalMs: 600_000, ...resumed, cli: { resumed: <T,>() => ({ start: -3000_000, redSince: "dddddddddddd" }) as T, between: async () => {} } });
    // 50 of its 60 minutes were spent on the older CLI: one more 10-minute wait, and red since the head it saw there.
    expect(r.line).toBe("Main CI stayed red for 1h (red since dddddddddd), at eeeeeeeeee: CI.");
    expect(resumed.now()).toBe(600_000);
  });

  // GitHub runs no CI (ci.yml disabled there): the repository's own pool judges main, by the App's commit status.
  describe("where the repository's own pool judges main", () => {
    const pooled = (looks: Array<Record<string, { state: string; description?: string } | null>>, people: Record<string, number> = {}, o: { toml?: string; runs?: FakeRun[]; statuses?: number; workflows?: string } = {}) => {
      const shas = Object.keys(looks[0]!);
      const repo = fakeRepo(looks.map(() => ({ head: shas[0]!, under: shas.slice(1), runs: o.runs ?? [] })), {}, people);
      let look = -1;
      const exec: Exec = (cmd, args, cwd) => {
        if (cmd === "git" && args[0] === "ls-remote") look = Math.min(look + 1, looks.length - 1);
        if (cmd === "git" && args[0] === "ls-tree") return { status: 0, stdout: ".codecast/ci.toml\n", stderr: "" };
        if (cmd === "git" && args[0] === "show") return { status: 0, stdout: o.toml ?? 'name = "app-ci"\n', stderr: "" };
        if (cmd === "gh" && args.some((a) => a.endsWith("/actions/workflows"))) return { status: 0, stdout: o.workflows ?? "", stderr: "" };
        const at = cmd === "gh" && args[0] === "api" ? /commits\/(\w+)\/statuses/.exec(args[1]!)?.[1] : null;
        if (at) return { status: o.statuses ?? 0, stdout: looks[look]![at] ? JSON.stringify(looks[look]![at]) : "", stderr: "" };
        return repo.exec(cmd, args, cwd);
      };
      return waitForMain({ cwd: ".", base: "main", deadlineMs: 600_000, intervalMs: 300_000, ...repo, exec });
    };
    const ok = { state: "success", description: "app-ci passed" };
    test("its pass ends the wait, once a pending run gave one", async () => {
      expect(await pooled([{ aaaa1: { state: "pending" } }, { aaaa1: ok }])).toEqual({ ok: true, line: "Main CI is green at aaaa1." });
    });
    test("a superseded or not triggered head is judged by the commit under it", async () => {
      expect((await pooled([{ aaaa1: { state: "success", description: "not triggered: no CI job runs for this change" }, bbbb2: { state: "error" }, cccc3: ok }])).line).toStartWith("Main CI is green at cccc3");
    });
    test("its failure is red, naming its jobs, and a person's fresh push it has not judged is waited for", async () => {
      expect(await pooled([{ aaaa1: { state: "failure", description: "app-ci failed: test-web" } }])).toEqual({ ok: false, line: "Main CI stayed red for 10m (red since aaaa1), at aaaa1: app-ci failed: test-web." });
      expect((await pooled([{ aaaa1: null, bbbb2: ok }], { aaaa1: 600 })).ok).toBe(false);
    });
    test("GitHub's old green never stands for a pool that is silent or cannot be read, unless GitHub still runs the workflow", async () => {
      const runs = [{ id: 20, name: "CI", status: "completed", conclusion: "success", sha: "bbbb2" }];
      const silent = [{ aaaa1: null, bbbb2: null }];
      expect(await pooled(silent, {}, { runs })).toEqual({ ok: false, line: "Main CI never read green in 10m: codecast/app-ci has not reported on main's newest commits." });
      expect((await pooled(silent, {}, { runs, toml: 'name = "app-ci' })).line).toContain(".codecast/ci.toml does not parse");
      expect((await pooled(silent, {}, { runs, statuses: 1 })).line).toContain("gh could not read codecast/app-ci on aaaa1");
      expect((await pooled(silent, {}, { runs, workflows: ".github/workflows/ci.yml\n" })).ok).toBe(true);
    });
  });

  test("spoken durations", () => {
    expect([spoken(40_000), spoken(23 * 60_000), spoken(65 * 60_000), spoken(4 * 3600_000)]).toEqual(["40s", "23m", "1h 5m", "4h"]);
  });
});
