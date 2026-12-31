import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseManifest, parseManifestText } from "./workspace/manifest.js";
import { parseDeployTargetsText, readDeployTargets } from "./workspace/deployTargetsFile.js";
import { deploysFor, shipSpec } from "./land/shipCheckout.js";
import { LIVE_NO_RUNNER } from "@codecast/shared/contracts/lineDeploy";
import { CLI_RELEASE_LATEST_URL } from "@codecast/shared/contracts/deploys";
import { targetDeployProfile, targetsOf } from "./lineDeploy.js";
import { awaitLive, LIVE_QUEUE_MAX_MS } from "./lineDeployLive.js";
import { shipPassBody } from "./land/shipCheckoutCli.js";
import { loadLineProfile } from "./lineProfile.js";
import { execFileSync } from "node:child_process";
import { commitTouchesTarget } from "@codecast/shared/contracts/deployTargets";
import { deployDuties, landedDuties, lineHeld } from "./workflow/awaitDeploy.js";

// A repository's deploy targets as the CLI reads them (docs/architecture/deploys.md DP10 to DP13).

const MANIFEST = `
[ship]
mode = "direct"

[[ship.deploy]]
name = "typing-guard"
when = ["web/**"]
run = "guard.sh"
stage = "before_push"

[[ship.deploy]]
name = "convex"
when = ["api/**"]
run = "deploy.sh"
stage = "before_push"
`;

const TARGETS = `
[[target]]
name = "backend"
ship = "convex"

[[target]]
name = "web"
runs = "push"
when = ["web/**"]
live = "github-status:acme - web"

[[target]]
name = "cli"
when = ["cli/**"]
run = "gh workflow run release.yml"
live = "json:https://dl.acme.dev/latest.json#sourceCommit,version"
rollback = "release.sh --back $sha"
`;

const REPO = path.resolve(import.meta.dir, "../../..");

function declared() {
  const ship = parseManifestText(MANIFEST)!.ship!;
  return parseDeployTargetsText(TARGETS, ship.deploy).map((e) => e.target);
}

describe("targets in .codecast/deploy.toml", () => {
  test("each [[target]] is one, a ship step's target takes the step's command and paths", () => {
    expect(targetsOf({ declared, line: () => null }).map((t) => [t.name, t.runs, t.live.kind, t.ship_stage, t.command ?? null])).toEqual([
      ["backend", "here", "marker", "before_push", "deploy.sh"],
      ["web", "push", "github-status", "press", null],
      ["cli", "here", "json", "press", "gh workflow run release.yml"],
    ]);
  });

  test("a ship runs its steps, and the step a target names carries that target", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-targets-"));
    fs.mkdirSync(path.join(root, ".codecast"));
    fs.writeFileSync(path.join(root, ".codecast/workspace.toml"), MANIFEST);
    fs.writeFileSync(path.join(root, ".codecast/deploy.toml"), TARGETS);
    const spec = shipSpec(root);
    expect(deploysFor(spec.deploy, ["api/x.ts", "cli/y.ts", "web/z.tsx"]).map((s) => [s.name, s.target ?? null])).toEqual([["typing-guard", null], ["convex", "backend"]]);
    fs.writeFileSync(path.join(root, ".codecast/deploy.toml"), "[[target]]\nname = 1\n");
    expect(shipSpec(root).deploy.map((s) => s.target ?? null)).toEqual([null, null]);
    fs.rmSync(root, { recursive: true });
  });

  test("a bad target is refused naming the file and its table", () => {
    expect(() => parseDeployTargetsText(`[[target]]\nname = "x"\nrun = "a"\nlive = "ping"\n`, [])).toThrow(/deploy.toml: target\[0\]: live "ping"/);
    expect(() => parseDeployTargetsText(`[[target]]\nname = "x"\n`, [])).toThrow(/needs run/);
  });

  test("workspace.toml keeps the [[ship.deploy]] schema every released CLI reads", () => {
    expect(() => parseManifestText(`[ship]\n[[ship.deploy]]\nrun = "a"\ntarget = "x"\n`)).toThrow(/unknown key in \[\[ship.deploy\]\]: 'target'/);
    expect(() => parseManifestText(`[ship]\n[[ship.deploy]]\nrun = "a"\nstage = "press"\n`)).toThrow(/stage/);
  });

  test("codecast's own files declare its six targets, and a ship sends only the backend", () => {
    const m = parseManifest(path.join(REPO, ".codecast/workspace.toml"))!;
    const targets = readDeployTargets(REPO, m.ship!.deploy);
    expect(targets.map((t) => t.name)).toEqual(["backend", "web", "cli", "cli-finalize", "mobile", "desktop"]);
    expect(deploysFor(shipSpec(REPO).deploy, ["packages/cli/src/index.ts", "packages/mobile/app.tsx", "packages/convex/convex/x.ts"]).map((s) => [s.name, s.target ?? null])).toEqual([["convex", "backend"]]);
    // The server forces each CLI release only when this target reads codecast's own release document.
    expect(targets.find((t) => t.name === "cli")!.live).toMatchObject({ kind: "json", url: CLI_RELEASE_LATEST_URL, version_field: "version" });
  });

  test("codecast's change runs send nothing themselves: backend at Land (Deploy only waits on it), web on push, and cli, mobile and desktop from the server once CI on main is green", () => {
    const spec = shipSpec(REPO);
    expect(spec.flow).toBe("change");
    const files = ["packages/convex/convex/x.ts", "packages/web/app/page.tsx", "packages/cli/src/index.ts", "packages/mobile/app.tsx", "packages/electron/main.js"];
    // Land runs these from the rebased change before it pushes (workflow/mergeStation.ts mainSteps).
    expect(deploysFor(spec.deploy.filter((s) => s.stage === "before_push"), files).map((s) => s.name)).toEqual(["typing-guard", "convex"]);
    const held = lineHeld(loadLineProfile(REPO).profile.deploy);
    expect(held).toEqual({});
    const { duties } = deployDuties(readDeployTargets(REPO, spec.deploy), files, { held });
    expect(duties.map((d) => [d.target, d.action, d.how])).toEqual([
      ["backend", "wait", "merge"],
      ["web", "wait", "push"],
      ["cli", "wait", "auto"],
      ["mobile", "wait", "auto"],
      ["desktop", "wait", "auto"],
    ]);
  });
});

describe("running a target's deploy", () => {
  test("the send is the target's command, or its rollback; a target read from elsewhere waits for its reader", () => {
    const [backend, , cli] = targetsOf({ declared, line: () => null });
    expect(targetDeployProfile(backend, "deploy")).toEqual({ command: "deploy.sh", target: "backend", trigger: "person" });
    expect(targetDeployProfile(cli, "rollback")).toMatchObject({ command: "release.sh --back $sha", live: "cast line deploy await-live $deploy" });
  });

  test("await-live passes once the deploy is recorded live, fails when it failed", async () => {
    const states = ["running", "running", "live"];
    const read = async () => ({ status: states.shift(), sha: "abcdef1234" });
    expect(await awaitLive({ deploy: "dp-1", read, sleep: async () => {}, log: () => {} })).toBe(0);
    expect(await awaitLive({ deploy: "dp-1", read: async () => ({ status: "failed" }), sleep: async () => {}, log: () => {} })).toBe(1);
    // A newer deploy went live and carries this one (a hand-cut CLI release while a send ran): Live is done, not failed.
    const said: string[] = [];
    expect(await awaitLive({ deploy: "dp-1", read: async () => ({ status: "cancelled", superseded_by: "dp-2" }), sleep: async () => {}, log: (l) => said.push(l) })).toBe(0);
    expect(said).toEqual(["dp-1 is carried by dp-2, which went live"]);
    expect(await awaitLive({ deploy: "dp-1", read: async () => ({ status: "cancelled" }), sleep: async () => {}, log: () => {} })).toBe(1);
  });
});

describe("Live for a target whose deploys run as a workflow", () => {
  const MIN = 60_000;
  const URL = "https://github.com/acme/app/actions/runs/49333610089";
  const PATH = ".github/workflows/deploy.yml";
  // A clock the waits move: each sleep passes that much time, and none goes past the Live station's cap.
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => { t += ms; if (t > 4 * 60 * MIN) throw new Error("waited past the Live station's timeout"); } };
  };
  // dp-5577: Live started as deploy.yml's run entered its eval gate, which was still going 30 minutes later.
  const gatedRun = (now: () => number, endsAt: number, conclusion = "success") => () =>
    now() < endsAt ? { status: "in_progress", conclusion: null, path: PATH } : { status: "completed", conclusion, path: PATH };

  test("a target that names a workflow waits on the deploy's run of it", () => {
    const [production] = parseDeployTargetsText(`
[[target]]
name = "production"
run = "./deploy.sh --sha $sha"
live = "json:https://api.acme.dev/health#gitSha"
workflow = "deploy.yml"
`, []).map((e) => e.target);
    expect(targetDeployProfile(production!, "deploy").live).toBe("cast line deploy await-live $deploy --workflow deploy.yml");
  });

  test("Live waits past 30 minutes while the run is going, and passes once the deploy is recorded live", async () => {
    const c = clock();
    const lines: string[] = [];
    const read = async () => ({ status: c.now() < 47 * MIN ? "running" : "live", sha: "b2412d77a5", url: URL });
    const code = await awaitLive({ deploy: "dp-5577", workflow: "deploy.yml", read, runState: gatedRun(c.now, 45 * MIN), ...c, log: (l) => lines.push(l) });
    expect(code).toBe(0);
    expect(c.now()).toBe(47 * MIN);
    expect(lines).toEqual([
      "deploy.yml run 49333610089 is in progress: Live waits until it ends",
      "deploy.yml run 49333610089 succeeded; waiting for dp-5577 to be recorded live",
      "dp-5577 is live at b2412d77a5",
    ]);
  });

  test("the 30 minutes count from the run's end", async () => {
    const c = clock();
    const lines: string[] = [];
    const code = await awaitLive({ deploy: "dp-5577", workflow: "deploy.yml", read: async () => ({ status: "running", url: URL }), runState: gatedRun(c.now, 45 * MIN), ...c, log: (l) => lines.push(l) });
    expect(code).toBe(1);
    // The last poll that saw the run going (44:40) plus 30 minutes.
    expect(c.now()).toBe(44 * MIN + 40_000 + 30 * MIN);
    expect(lines.at(-1)).toBe("dp-5577 was not recorded live within 30 minutes of its deploy.yml run ending");
  });

  test("a run that fails or is cancelled fails Live at once", async () => {
    for (const conclusion of ["failure", "cancelled"]) {
      const c = clock();
      const lines: string[] = [];
      const code = await awaitLive({ deploy: "dp-5577", workflow: "deploy.yml", read: async () => ({ status: "running", url: URL }), runState: gatedRun(c.now, 12 * MIN, conclusion), runJobs: () => ({ total_count: 1, jobs: [{ status: "completed", conclusion, runner_id: 7, steps: [{}] }] }), ...c, log: (l) => lines.push(l) });
      expect([conclusion, code, c.now()]).toEqual([conclusion, 1, 12 * MIN]);
      expect(lines.at(-1)).toBe(`dp-5577: its deploy.yml run ended ${conclusion}: ${URL}`);
    }
  });

  test("a deploy with no run, a run it cannot read, or one of another workflow keeps the 30 minutes from the start", async () => {
    const cases: Array<{ name: string; workflow?: string; url?: string; state: () => { status: string; conclusion: null; path: string } | null; said?: string }> = [
      { name: "no run", state: () => { throw new Error("a deploy with no run reads none"); } },
      { name: "a url that is no run", url: "https://railway.app/deploy/1", state: () => { throw new Error("a deploy with no run reads none"); } },
      { name: "unread", url: URL, state: () => null, said: "Could not read run 49333610089 on GitHub; Live waits 30 minutes" },
      { name: "unread, workflow named", url: URL, workflow: "deploy.yml", state: () => null, said: "Could not read run 49333610089 on GitHub; Live waits 30 minutes" },
      { name: "another workflow", url: URL, workflow: "deploy.yml", state: () => ({ status: "in_progress", conclusion: null, path: ".github/workflows/ci.yml" }), said: "Run 49333610089 is .github/workflows/ci.yml, not deploy.yml; Live waits 30 minutes" },
    ];
    for (const k of cases) {
      const c = clock();
      const lines: string[] = [];
      const code = await awaitLive({ deploy: "dp-1", ...(k.workflow ? { workflow: k.workflow } : {}), read: async () => ({ status: "running", ...(k.url ? { url: k.url } : {}) }), runState: k.state, ...c, log: (l) => lines.push(l) });
      expect([k.name, code, c.now()]).toEqual([k.name, 1, 30 * MIN]);
      expect(lines).toEqual([...(k.said ? [k.said] : []), "dp-1 was not recorded live within 30 minutes"]);
    }
  });
});

// Desktop's send dispatches its own workflow and names the run it made; its target names no `workflow` (ct-116894).
describe("Live for a deploy that recorded a GitHub run its target does not name", () => {
  const MIN = 60_000;
  const URL = "https://github.com/acme/app/actions/runs/51166861013";
  const PATH = ".github/workflows/cut-desktop-release.yml";
  const NO_RUNNER = { total_count: 1, jobs: [{ status: "completed", conclusion: "cancelled", runner_id: 0, steps: [] }] };
  const RAN = { total_count: 1, jobs: [{ status: "completed", conclusion: "failure", runner_id: 7, steps: [{ name: "build" }] }] };
  const QUEUED = { total_count: 1, jobs: [{ status: "queued", conclusion: null, runner_id: 0, steps: [] }] };
  type Phase = [until: number, status: string, conclusion?: string];
  /** One wait over a run that moves through `phases` (each until its minute; the last one stands), live at `liveAt`. */
  async function wait(phases: Phase[], over: { liveAt?: number; jobs?: () => unknown; queueMs?: number; read?: () => Record<string, unknown> } = {}) {
    let t = 0;
    const lines: string[] = [];
    const code = await awaitLive({
      deploy: "dp-8070",
      now: () => t,
      sleep: async (ms) => { t += ms; if (t > 4 * 60 * MIN) throw new Error("waited past the Live station's timeout"); },
      read: async () => over.read?.() ?? ({ status: over.liveAt !== undefined && t >= over.liveAt * MIN ? "live" : "running", url: URL }),
      runState: () => {
        const [, status, conclusion] = phases.find(([until]) => t < until * MIN) ?? phases.at(-1)!;
        return { status, conclusion: conclusion ?? null, path: PATH };
      },
      runJobs: () => (over.jobs ? over.jobs() : RAN),
      ...(over.queueMs ? { queueMs: over.queueMs } : {}),
      log: (l) => lines.push(l),
    });
    return { code, minute: t / MIN, lines };
  }

  test("a run queued past 30 minutes is waited on, then built, then live", async () => {
    const r = await wait([[50, "queued"], [70, "in_progress"], [71, "completed", "success"]], { liveAt: 75 });
    expect(r).toEqual({ code: 0, minute: 75, lines: [
      "Waiting for a GitHub runner for cut-desktop-release.yml run 51166861013",
      "A GitHub runner took cut-desktop-release.yml run 51166861013",
      "cut-desktop-release.yml run 51166861013 is in progress: Live waits until it ends",
      "cut-desktop-release.yml run 51166861013 succeeded; waiting for dp-8070 to be recorded live",
      "dp-8070 is live",
    ] });
  });

  test("the 30 minutes start when the run succeeds", async () => {
    const r = await wait([[45, "in_progress"], [46, "completed", "success"]]);
    expect(r.code).toBe(1);
    expect(r.minute).toBeCloseTo(75, 0);
    expect(r.lines.at(-1)).toBe("dp-8070 was not recorded live within 30 minutes of its cut-desktop-release.yml run ending");
  });

  test("a run that ran and failed, or was cancelled, fails Live at once", async () => {
    for (const conclusion of ["failure", "cancelled"]) {
      const r = await wait([[12, "in_progress"], [13, "completed", conclusion]]);
      expect([conclusion, r.code, r.minute]).toEqual([conclusion, 1, 12]);
      expect(r.lines.at(-1)).toBe(`dp-8070: its cut-desktop-release.yml run ended ${conclusion}: ${URL}`);
    }
  });

  test("a run GitHub ended for want of a runner exits as one that tried nothing", async () => {
    const r = await wait([[16, "queued"], [17, "completed", "failure"]], { jobs: () => NO_RUNNER });
    expect([r.code, r.minute]).toEqual([LIVE_NO_RUNNER, 16]);
    expect(r.lines.at(-1)).toBe("GitHub had no runner free for cut-desktop-release.yml: the run ended before any of its jobs started, so nothing was tried.");
    // The server read the same from the run's webhook first, and closed the deploy.
    const closed = await wait([[1, "queued"]], { read: () => ({ status: "failed", no_runner: true, note: "GitHub had no runner free for Cut", url: URL }) });
    expect(closed).toEqual({ code: LIVE_NO_RUNNER, minute: 0, lines: ["dp-8070 failed: GitHub had no runner free for Cut"] });
  });

  test("a failed run whose jobs GitHub will not show is asked again twice, then is a run that ran", async () => {
    let asked = 0;
    const r = await wait([[5, "in_progress"], [6, "completed", "failure"]], { jobs: () => { asked++; return null; } });
    expect([r.code, asked]).toEqual([1, 3]);
    let late = 0;
    expect((await wait([[5, "queued"], [6, "completed", "failure"]], { jobs: () => (late++ ? NO_RUNNER : QUEUED) })).code).toBe(LIVE_NO_RUNNER);
  });

  test("a run that never gets a runner ends at the queue's limit, saying so", async () => {
    const r = await wait([[1, "queued"]], { jobs: () => QUEUED, queueMs: 180 * MIN });
    expect([r.code, r.minute]).toEqual([LIVE_NO_RUNNER, 180]);
    expect(r.lines.at(-1)).toBe(`cut-desktop-release.yml run 51166861013 never got a GitHub runner in 180 minutes, so nothing was tried: ${URL}`);
    // No limit named: it still ends before the Live station's timeout would end it with no reason.
    expect(await wait([[1, "queued"]], { jobs: () => QUEUED })).toMatchObject({ code: LIVE_NO_RUNNER, minute: LIVE_QUEUE_MAX_MS / MIN });
  });

  test("a run still queued at the limit ends in words when its job list says nothing", async () => {
    // Behind another run of its concurrency group GitHub lists no jobs: nothing was tried.
    const pending = await wait([[1, "pending"]], { jobs: () => ({ total_count: 0, jobs: [] }), queueMs: 180 * MIN });
    expect([pending.code, pending.minute]).toEqual([LIVE_NO_RUNNER, 180]);
    // Jobs nobody can read may have run, so the deploy failed; one lost read is asked again.
    const unread = await wait([[1, "queued"]], { jobs: () => null, queueMs: 180 * MIN });
    expect(unread.code).toBe(1);
    expect(unread.minute).toBeCloseTo(180.67, 1);
    expect(unread.lines.at(-1)).toBe(`cut-desktop-release.yml run 51166861013 is still queued after 180 minutes, and GitHub does not show whether any of its jobs ran: ${URL}`);
    let asked = 0;
    expect((await wait([[1, "queued"]], { jobs: () => (asked++ ? QUEUED : null), queueMs: 180 * MIN })).code).toBe(LIVE_NO_RUNNER);
  });

  test("a run whose first job ran is not one that never got a runner, though a later job queues", async () => {
    const jobs = () => ({ total_count: 2, jobs: [{ status: "completed", conclusion: "success", runner_id: 7, steps: [{}] }, ...QUEUED.jobs] });
    const r = await wait([[70, "queued"], [80, "in_progress"], [81, "completed", "success"]], { jobs, queueMs: 60 * MIN, liveAt: 82 });
    expect(r.code).toBe(0);
  });

  test("the target's deadline is the queue's limit", () => {
    const [desktop, web] = parseDeployTargetsText(`
[[target]]
name = "desktop"
run = "cut.sh $sha"
live = "json:https://dl.acme.dev/release.json#sha"
deadline = "3h"

[[target]]
name = "press"
run = "cut.sh $sha"
live = "json:https://dl.acme.dev/press.json#sha"
`, []).map((e) => e.target);
    expect(targetDeployProfile(desktop!, "deploy").live).toBe("cast line deploy await-live $deploy --queue 180m");
    expect(targetDeployProfile(web!, "deploy").live).toBe("cast line deploy await-live $deploy");
  });
});

describe("a ship pass as codecast records it", () => {
  test("each commit names its session, held groups count their files, target steps keep their target", () => {
    const plan: any = { groups: [{ id: "s:jx7abcd", session: { id: "jx7abcd", conversation_id: "conv1" } }, { id: "unattributed", session: null }] };
    const outcome: any = {
      ok: true, stage: "done", base: "b".repeat(40), tip: "c".repeat(40), pushed: "d".repeat(40),
      commits: [{ sha: "d".repeat(40), message: "feat: x", group: "s:jx7abcd", files: 3 }, { sha: "e".repeat(40), message: "chore", group: "unattributed", files: 1 }],
      held: [{ group: "s:other", paths: ["a", "b"], note: "mid-turn" }],
      deploys: [{ name: "convex", stage: "before_push", ok: true, target: "backend", dirty: 2 }],
    };
    const body: any = shipPassBody(plan, outcome, "acme/app", 1, "dev1");
    expect(body.commits).toEqual([
      { sha: "d".repeat(40), message: "feat: x", files: 3, session_id: "jx7abcd", conversation_id: "conv1" },
      { sha: "e".repeat(40), message: "chore", files: 1 },
    ]);
    expect(body.held).toEqual([{ group: "s:other", paths: 2, note: "mid-turn" }]);
    expect(body.deploys).toEqual([{ name: "convex", stage: "before_push", ok: true, target: "backend", dirty: 2 }]);
    expect(body).toMatchObject({ repository: "acme/app", pushed: "d".repeat(40), device_id: "dev1" });
  });

  test("a deploy step's push carries what it changed and when its diff read prod, only when the diff ran", () => {
    const outcome: any = {
      ok: true, stage: "done", commits: [], held: [],
      deploys: [
        { name: "convex", stage: "before_push", ok: true, target: "backend", machine: "box", via: "deploy.sh", adds: ["fn:a:b"], drops: [], changes_read_at: 1234, pushed_at: Date.now() - 60_000 },
        { name: "convex2", stage: "before_push", ok: true, target: "backend", machine: "box", via: "deploy.sh", changes_read_at: 1234 },
      ],
    };
    const body: any = shipPassBody({ groups: [] } as any, outcome, "acme/app", 1, "dev1");
    expect(body.deploys[0]).toMatchObject({ name: "convex", stage: "before_push", ok: true, target: "backend", machine: "box", via: "deploy.sh", adds: ["fn:a:b"], drops: [] });
    // Sent as an age (the read at 1234 is long ago by now), dated by the server's clock.
    expect(body.deploys[0].changes_read_age_ms).toBeGreaterThan(0);
    expect(body.deploys[0]).not.toHaveProperty("changes_read_at");
    expect(body.deploys[1]).not.toHaveProperty("changes_read_age_ms");
    // When the step pushed, as an age: about a minute ago here.
    expect(body.deploys[0].pushed_age_ms).toBeGreaterThanOrEqual(60_000);
    expect(body.deploys[0]).not.toHaveProperty("pushed_at");
  });
});

test("only the signing cut queues Linux finalize, even when GitHub cuts the CLI", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "checked-in-targets-"));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd, encoding: "utf8" }).trim();
  git(repo, "init", "-q", "-b", "main");
  fs.mkdirSync(path.join(repo, ".codecast"));
  for (const file of ["deploy.toml", "workspace.toml", "line.toml"]) {
    const src = path.resolve(import.meta.dir, "../../../.codecast", file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(repo, ".codecast", file));
  }
  git(repo, "add", ".codecast");
  git(repo, "commit", "-qm", "checked-in deploy targets");
  const sha = git(repo, "rev-parse", "HEAD");
  const cases: [string, string[]][] = [
    ["docs/readme.md", []], ["packages/cli/src/a.test.ts", []],
    ["packages/mobile/app/index.tsx", ["mobile"]], ["packages/cli/src/index.ts", ["cli"]],
  ];
  for (const [file, expected] of cases) {
    const plan = await landedDuties(repo, { sha, files: [file] }, { send: "release" });
    expect(plan.duties.map(d => d.target)).toEqual(expected);
  }
  const { commitTargets } = await import("./lineDeploy.js");
  const job = (await commitTargets(repo, sha)).targets.find(t => t.name === "cli-finalize")!;
  expect(job.policy).toBe("press");
  expect(commitTouchesTarget(job, null)).toBe(false);
  expect(commitTouchesTarget(job, cases.map(([file]) => file))).toBe(false);
});
