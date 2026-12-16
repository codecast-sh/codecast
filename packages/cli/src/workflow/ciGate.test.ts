// The Deploy station's CI gate reads the CI each target's `ci_workflow` names, as the server's auto rule does
// (ct-111332). The release's version bump 2ab1d06 had no GitHub run (a bot token starts no workflow) and a green
// codecast-ci run; its parent fa58bd5 was green on GitHub and red on codecast-ci. Reading GitHub, the station waited
// "no CI yet" on the first and called the second green while the server held it.
import { describe, expect, test } from "bun:test";
import { parseDeployTargets } from "@codecast/shared/contracts/deployTargets";
import { deployDuties, mainCiAt } from "./awaitDeploy";
import { decidingGate, runnerCiAt, runnerVerdict, type ShownRun } from "./ciGate";

const runner = (conclusion: string | null, extra: Partial<ShownRun> = {}): ShownRun => ({
  kind: "runner", name: "codecast-ci", run_kind: "main", status: conclusion ? "completed" : "in_progress", conclusion, started_at: 1_000, jobs: [], ...extra,
});
const githubCi: ShownRun = { kind: "workflow", name: "CI", path: ".github/workflows/ci.yml", run_kind: null, status: "completed", conclusion: "success", started_at: 900 };
const show = (runs: ShownRun[]) => async () => ({ code: 0, out: JSON.stringify({ sha: "x", runs, requests: [] }) });
const noGithubRuns = async (args: string[]) => ({ code: 0, out: args[0] === "workflow" ? "[]" : "[]" });

describe("the Deploy station's gate on a runner-decided target", () => {
  test("a release's version bump with no GitHub run reads the runner's green verdict", async () => {
    // What the station read before: GitHub has nothing on the bump, so it waited "no CI yet".
    expect(await mainCiAt("/", "2ab1d06", {}, noGithubRuns)).toEqual({ state: "none", red: [] });
    expect(await mainCiAt("/", "2ab1d06", { runner: "codecast-ci" }, noGithubRuns, show([runner("success")]))).toEqual({ state: "passed", red: [] });
  });

  test("a commit GitHub passed and the runner failed is red, naming the runner's counted failed jobs", async () => {
    const jobs = [
      { name: "lint", conclusion: "skipped", counts: false },
      { name: "test-web.4-4", conclusion: "failure", counts: true },
      { name: "advisory", conclusion: "failure", counts: false },
      { name: "verify", conclusion: "failure", counts: true },
    ];
    expect(await mainCiAt("/", "fa58bd5", { runner: "codecast-ci" }, noGithubRuns, show([githubCi, runner("failure", { jobs })]))).toEqual({ state: "failed", red: ["test-web.4-4", "verify"] });
  });

  test("a commit the runner has not judged 10 minutes after its push takes GitHub's verdict, as the server's rule does", () => {
    const pushed = githubCi.started_at!;
    const red: ShownRun = { ...githubCi, conclusion: "failure" };
    // Within 10 minutes the runner is waited on: missing, queued or running.
    expect(runnerVerdict([githubCi], "codecast-ci", pushed + 9 * 60_000)).toEqual({ state: "none", red: [] });
    expect(runnerVerdict([githubCi, runner(null)], "codecast-ci", pushed + 9 * 60_000)).toEqual({ state: "running", red: [] });
    // Past it, a missing, still running or infra runner verdict gives way to GitHub's, green or red.
    for (const own of [[], [runner(null)], [runner("infra")]]) {
      expect(runnerVerdict([githubCi, ...own], "codecast-ci", pushed + 11 * 60_000)).toEqual({ state: "passed", red: [] });
      expect(runnerVerdict([red, ...own], "codecast-ci", pushed + 11 * 60_000)).toEqual({ state: "failed", red: ["CI"] });
    }
    // Only GitHub's run of the workflow the runner runs stands in: a release or deploy workflow's run says nothing.
    expect(runnerVerdict([{ ...githubCi, name: "Cut signed CLI release", path: ".github/workflows/cut-cli-release.yml" }], "codecast-ci", pushed + 11 * 60_000)).toEqual({ state: "none", red: [] });
    // A runner verdict always stands, however late; with GitHub's CI off the runner is waited on forever.
    expect(runnerVerdict([githubCi, runner("failure")], "codecast-ci", pushed + 60 * 60_000)).toEqual({ state: "failed", red: ["codecast-ci"] });
    expect(runnerVerdict([runner(null)], "codecast-ci", pushed + 60 * 60_000)).toEqual({ state: "running", red: [] });
  });

  test("reads only that runner's main runs, the newest speaking; an infra end or an unread answer is no verdict yet", async () => {
    expect(runnerVerdict([githubCi], "codecast-ci", 900 + 60_000)).toEqual({ state: "none", red: [] });
    expect(runnerVerdict([runner("success", { run_kind: "landing" })], "codecast-ci")).toEqual({ state: "none", red: [] });
    // A passed landing run main took as its own (ciLeases adoptLanding) is main's verdict; a red or infra one never is.
    expect(runnerVerdict([runner("success", { run_kind: "landing", main_verdict_at: 2_000 })], "codecast-ci")).toEqual({ state: "passed", red: [] });
    expect(runnerVerdict([runner("failure", { run_kind: "landing", main_verdict_at: 2_000 })], "codecast-ci")).toEqual({ state: "none", red: [] });
    expect(runnerVerdict([runner("infra", { run_kind: "landing", main_verdict_at: 2_000 })], "codecast-ci")).toEqual({ state: "none", red: [] });
    expect(runnerVerdict([runner("success", { name: "union-ci" })], "codecast-ci")).toEqual({ state: "none", red: [] });
    expect(runnerVerdict([runner(null)], "codecast-ci")).toEqual({ state: "running", red: [] });
    expect(runnerVerdict([runner("infra")], "codecast-ci")).toEqual({ state: "none", red: [] });
    expect(runnerVerdict([runner("failure", { started_at: 1 }), runner("success", { started_at: 2 })], "codecast-ci")).toEqual({ state: "passed", red: [] });
    expect(runnerVerdict([runner("failure")], "codecast-ci")).toEqual({ state: "failed", red: ["codecast-ci"] });
    expect(await runnerCiAt("x", "codecast-ci", async () => ({ code: 1, out: "" }))).toEqual({ state: "none", red: [] });
    expect(await runnerCiAt("x", "codecast-ci", async () => ({ code: 0, out: "not json" }))).toEqual({ state: "none", red: [] });
    expect(await runnerCiAt("x", "codecast-ci")).toEqual({ state: "none", red: [] });
  });
});

describe("each duty's gate is the CI its target's ci_workflow names", () => {
  const targets = parseDeployTargets({
    target: [
      { name: "mobile", run: "ota.sh $sha", policy: "auto", when: "mobile/**", ci_workflow: "runner:codecast-ci" },
      { name: "desktop", run: "cut.sh", policy: "auto", when: "electron/**", ci_workflow: "runner:codecast-ci" },
      { name: "worker", run: "w.sh", policy: "auto", when: "worker/**", ci_workflow: "ci.yml" },
      { name: "plain", run: "p.sh", policy: "auto", when: "plain/**" },
      { name: "api", run: "a.sh", policy: "release", ci: "cast line deploy ci --workflow ci.yml", when: "api/**", ci_workflow: "runner:codecast-ci" },
      { name: "prod", run: "d.sh", workflow: "deploy.yml", when: "prod/**" },
    ],
  }, []);
  const gateOf = (file: string) => deployDuties(targets, [file]).duties[0].ci;

  test("a runner, a named workflow, or every check but the deploy workflows", () => {
    expect(gateOf("mobile/a.ts")).toEqual({ runner: "codecast-ci" });
    // A desktop release's bump is pushed by the same bot token; its target names the runner too.
    expect(gateOf("electron/package.json")).toEqual({ runner: "codecast-ci" });
    expect(gateOf("worker/a.ts")).toEqual({ workflow: "ci.yml" });
    expect(gateOf("plain/a.ts")).toEqual({ exclude: ["deploy.yml"] });
    // A release target's `ci` step waits on its deciding CI when the target names one, as the server reads it.
    expect(gateOf("api/a.ts")).toEqual({ runner: "codecast-ci" });
    expect(decidingGate(undefined)).toBeNull();
  });
});
