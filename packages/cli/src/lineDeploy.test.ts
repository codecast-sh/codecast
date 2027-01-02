import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseWorkflowSource, validateWorkflow } from "./workflow/parser";
import { BUILTIN_WORKFLOW_TEMPLATES } from "./workflow/templates";
import { spawnSync } from "node:child_process";
import { CLI_SEND_MS, FINALIZE_PUBLISHING, DEPLOY_CANCELLED, LIVE_NO_RUNNER, SEND_CI_RED } from "@codecast/shared/contracts/lineDeploy";
import { checkoutTargets, deployEnv, deployFailureSignal, devPushLine, expandDeployCommand, failedStep, followJobs, formatDeploy, formatTargets, jobsVerdict, pinnedSha, returnDeploy, runDeployStep as realRunDeployStep, waitForCi, watchDeploy } from "./lineDeploy";
import { diskProbe } from "./diskFull";
import { askFinalize, awaitFinalize, LIVE_QUEUE_MAX_MS, LIVE_WAIT_MS } from "./lineDeployLive";
import { cannotPush, waitForDeployEnd, WAIT_FOR_DEPLOY_POLL_MS } from "./lineDeployWait";
import { askUntilRead, releaseRequest, requestShaFor } from "./deployCommand";
import { expandScriptVars } from "./workflow/commandStation";

// These tests isolate reports and commands; deployAtCommit.test.ts covers real checkout selection.
const runDeployStep: typeof realRunDeployStep = opts => realRunDeployStep({
  checkout: async root => ({ cwd: root, said: null, release: async () => {} }), ...opts,
});

// The line's deploy stage (deploys.md DP2, DP8, DP9): each step runs a
// profile command with no model keys, judges one sha, and a failed one comes
// back to the line as a finding. Synthetic data only.

describe("the deploy path's environment", () => {
  test("model and cloud keys never reach the deploy path; the deploy's own vars do", () => {
    const env = deployEnv({ PATH: "/bin", OPENROUTER_API_KEY: "x", ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "x", AWS_SECRET_ACCESS_KEY: "x", FAL_KEY: "x", GH_TOKEN: "keep" }, { id: "dp-3", sha: "abc" });
    expect(Object.keys(env).sort()).toEqual(["CAST_DEPLOY_ID", "CAST_DEPLOY_SHA", "GH_TOKEN", "PATH"]);
  });

  test("$sha, $deploy and $actor expand quoted", () => {
    expect(expandDeployCommand("./deploy.sh --sha $sha --actor $actor # $deploy", { sha: "abc", deploy: "dp-3", actor: "Ana O'Neil" }))
      .toBe(`./deploy.sh --sha 'abc' --actor 'Ana O'\\''Neil' # 'dp-3'`);
  });
});

describe("the line-deploy graph", () => {
  test("is shipped, valid, runs the steps in order and sends every failure back to the line", () => {
    const g = parseWorkflowSource(BUILTIN_WORKFLOW_TEMPLATES["line-deploy"]);
    expect(validateWorkflow(g)).toEqual([]);
    const next = (from: string, outcome: string) => g.edges.find((e) => e.from === from && e.condition === `outcome = ${outcome}`)?.to;
    const order = ["ci"];
    while (next(order[order.length - 1], "success")) order.push(next(order[order.length - 1], "success")!);
    expect(order).toEqual(["ci", "send", "gate", "rollout", "live", "finish", "watch"]);
    for (const s of ["ci", "send", "gate", "rollout", "live", "finish"]) expect(next(s, "failure")).toBe("returned");
  });

  test("Back to the line passes --note an argument even when the run recorded no last_error", () => {
    // dp-5944: a step that failed without setting last_error left `--note` bare, and commander refused the command,
    // so the deploy was never marked failed nor filed.
    const script = parseWorkflowSource(BUILTIN_WORKFLOW_TEMPLATES["line-deploy"]).nodes.get("returned")!.script!;
    const argv = (context: Record<string, string>) => {
      const r = spawnSync("bash", ["-c", `cast() { printf '%s\\n' "$@"; }; ${expandScriptVars(script, context)}`], { encoding: "utf-8" });
      return r.stdout.split("\n").slice(0, -1);
    };
    expect(argv({ goal: "dp-1", run_id: "r1" }).slice(-2)).toEqual(["--note", ""]);
    expect(argv({ goal: "dp-1", run_id: "r1", last_error: `exited 1: "red" $HOME \`x\`` }).slice(-2)).toEqual(["--note", `exited 1: "red" $HOME \`x\``]);
  });

  test("Live's station holds a healthy gated workflow run and the wait after its end (awaitLive)", () => {
    const g = parseWorkflowSource(BUILTIN_WORKFLOW_TEMPLATES["line-deploy"]);
    // dp-5577 stopped at the station's old 1800s while deploy.yml was in its eval gate; healthy runs took up to 141 minutes.
    expect(g.nodes.get("live")!.timeout! * 1000).toBeGreaterThanOrEqual(141 * 60_000 + LIVE_WAIT_MS);
    // A run that never gets a runner ends in words of its own before the station's timeout.
    expect(g.nodes.get("live")!.timeout! * 1000).toBeGreaterThan(LIVE_QUEUE_MAX_MS);
  });
});

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "line-deploy-"));

function fakeServer(deploy: Record<string, any>) {
  const posts: Array<[string, any]> = [];
  const row: Record<string, any> = { short_id: "dp-3", status: "requested", target: "production", carries: [], started_by: { name: "Ana" }, ...deploy };
  const post = async (p: string, b: any) => {
    posts.push([p, b]);
    if (p === "/cli/line/deploy/report") {
      if (b.sha && !row.sha) row.sha = b.sha;
      if (b.url) row.url = b.url;
      if (b.run_id && !row.run_id) row.run_id = b.run_id;
      if (["requested", "running"].includes(row.status)) row.status = b.status;
    }
    if (p === "/cli/signal/add") return { short_id: "sg-1", task_short_id: "ct-90" };
    return {};
  };
  return { row, posts, post, read: async () => ({ ...row }) };
}

test("the running and entering reports identify a guarded send before checkout", async () => {
  const targets = await checkoutTargets(path.resolve(import.meta.dir, "../../.."));
  for (const name of ["mobile", "desktop", "legacy"]) {
    const command = name === "legacy" ? "packages/mobile/scripts/ota.sh $sha" : targets.find(t => t.name === name)!.command;
    const s = fakeServer({ sha: "a".repeat(40), target: name });
    for (const step of ["ci", "send"] as const) {
      await runDeployStep({ step, deploy: "dp-3", root: tmp(), profile: { command }, read: s.read, post: s.post, log: () => {},
        checkout: async () => ({ error: "test stopped at checkout" }) });
    }
    expect(s.posts.map(([, body]) => [body.entering, body.claims_publication])).toEqual([
      [undefined, name === "legacy" ? undefined : true], ["send", name === "legacy" ? undefined : true],
    ]);
  }
});

describe("a deploy step", () => {
  test("finish runs on a live deploy with the version that went out, and marks a marker target live first", async () => {
    const live = fakeServer({ sha: "abc1234def", status: "live", version: "1.2.3" });
    const out: string[] = [];
    const r = await runDeployStep({ step: "finish", deploy: "dp-3", root: tmp(), profile: { command: "x", finish: "echo floor $version $CAST_DEPLOY_VERSION" }, read: live.read, post: live.post, log: (l) => out.push(l) });
    expect(r.code).toBe(0);
    expect(out.join("")).toContain("floor 1.2.3 1.2.3");
    expect(live.posts).toEqual([]);

    const marker = fakeServer({ sha: "abc1234def", status: "running" });
    await runDeployStep({ step: "finish", deploy: "dp-3", root: tmp(), profile: { command: "x", finish: "true" }, read: marker.read, post: marker.post, log: () => {} });
    expect(marker.posts[0][1]).toMatchObject({ status: "live", sha: "abc1234def" });
    expect(marker.row.status).toBe("live");
  });

  test("finish that needs a version refuses when none was recorded; other steps still skip a live deploy", async () => {
    const s = fakeServer({ sha: "abc1234def", status: "live" });
    const r = await runDeployStep({ step: "finish", deploy: "dp-3", root: tmp(), profile: { command: "x", finish: "cast force-update $version" }, read: s.read, post: s.post, log: () => {} });
    expect(r.code).toBe(1);
    expect(r.note).toContain("no version recorded");
    const send = await runDeployStep({ step: "send", deploy: "dp-3", root: tmp(), profile: { command: "exit 9" }, read: s.read, post: s.post, log: () => {} });
    expect(send.code).toBe(0);
  });

  test("a rollback queued behind a deploy already sending runs its command only once that deploy ended", async () => {
    const s = fakeServer({ sha: "abc1234def", action: "rollback", waits_for: "dp-2" });
    const order: string[] = [];
    let reads = 0;
    const read = async (ref: string) => {
      if (ref !== "dp-2") return s.read();
      reads += 1;
      const status = reads < 3 ? "running" : "live";
      order.push(`dp-2 ${status}`);
      return { short_id: "dp-2", status };
    };
    const exec = async () => { order.push("rollback command"); return 0; };
    const r = await runDeployStep({ step: "send", deploy: "dp-3", root: tmp(), profile: { command: "./deploy.sh --rollback --sha $sha" }, read, post: s.post, report: s.post, log: () => {}, exec, sleep: async () => {}, checkout: async (root: string) => ({ cwd: root, said: null, release: async () => {} }) } as any);
    expect(r.code).toBe(0);
    expect(order).toEqual(["dp-2 running", "dp-2 running", "dp-2 live", "rollback command"]);
    expect(s.posts.some(([, b]) => /waiting for dp-2/.test(b.note ?? ""))).toBe(true);
  });

  test("a deploy entering its Gate under a pause comes back cancelled and runs no gate command", async () => {
    const s = fakeServer({ sha: "abc1234def", status: "running" });
    const post = async (p: string, b: any) => { await s.post(p, b); return b.entering ? { short_id: "dp-3", status: "cancelled" } : {}; };
    let ran = false;
    const exec = async () => { ran = true; return 0; };
    const r = await runDeployStep({ step: "gate", deploy: "dp-3", root: tmp(), profile: { command: "x", gate: "./gate.sh" }, read: s.read, post, log: () => {}, exec, checkout: async (root: string) => ({ cwd: root, said: null, release: async () => {} }) } as any);
    expect(r.code).toBe(0);
    expect(ran).toBe(false);
    expect(s.posts.find(([, b]) => b.entering)?.[1]).toMatchObject({ entering: "gate" });
  });

  test("a deploy can push until its pushing steps are done: a Gate or Live still running does not hold a rollback once it is closed", () => {
    expect(cannotPush({ status: "running", steps: [{ id: "send", status: "completed" }, { id: "gate", status: "running" }] })).toBe(false);
    expect(cannotPush({ status: "cancelled", steps: [{ id: "send", status: "completed" }, { id: "gate", status: "running" }] })).toBe(true);
    expect(cannotPush({ status: "running", steps: [{ id: "send", status: "completed" }, { id: "gate", status: "completed" }, { id: "rollout", status: "completed" }, { id: "live", status: "running" }] })).toBe(true);
    // Closed while its Send still runs: the command may still push.
    expect(cannotPush({ status: "cancelled", steps: [{ id: "send", status: "running" }] })).toBe(false);
    // Cancelled before its Send began: the runner starts nothing on a cancelled run.
    expect(cannotPush({ status: "cancelled", steps: [{ id: "ci", status: "completed" }, { id: "send", status: "pending" }] })).toBe(true);
    expect(cannotPush({ status: "requested" })).toBe(false);
    expect(cannotPush(null)).toBe(true);
  });

  test("a rollback still waiting when its wait runs out fails without running its command", async () => {
    let t = 0;
    const r = await waitForDeployEnd({ deploy: "dp-2", read: async () => ({ status: "running" }), say: () => {}, sleep: async () => { t += WAIT_FOR_DEPLOY_POLL_MS; }, now: () => t });
    expect(r).toEqual({ ok: false, why: "dp-2 was still sending or rolling out after 30 minutes; this rollback did not run, so ask for it again once dp-2 ends" });
  });

  test("the first step fixes the sha and names the run; the next reads that sha back", async () => {
    const s = fakeServer({});
    const out: string[] = [];
    const ci = await runDeployStep({ step: "ci", deploy: "dp-3", root: tmp(), profile: { command: "x", ci: "echo ci on $sha" }, runId: "run_9", read: s.read, post: s.post, log: (l) => out.push(l), head: () => ({ sha: "abc1234def", branch: "main" }) });
    expect(ci.code).toBe(0);
    expect(out.join("")).toContain("ci on abc1234def");
    expect(s.posts[0][1]).toMatchObject({ status: "running", sha: "abc1234def", run_id: "run_9" });
    const send = await runDeployStep({ step: "send", deploy: "dp-3", root: tmp(), profile: { command: "echo $CAST_DEPLOY_SHA; echo https://github.com/acme/app/actions/runs/42" }, read: s.read, post: s.post, log: () => {}, head: () => ({ sha: "fffffff000", branch: "main" }) });
    expect(send.code).toBe(0);
    expect(s.row.url).toBe("https://github.com/acme/app/actions/runs/42");
    expect(s.row.sha).toBe("abc1234def");
  });

  // A release script prints its Actions run, then polls; a run stopped in that wait must leave the deploy naming the run.
  test("the send names the Actions run on the deploy as soon as it prints it, before the send ends", async () => {
    const s = fakeServer({ sha: "abc1234def", status: "running" });
    let sawUrlBeforeExit = false;
    const exec = async (_cmd: string, _env: unknown, _cwd: string, onData: (c: string) => void) => {
      onData("dispatched\nhttps://github.com/acme/app/actions/runs/77\n");
      await new Promise((r) => setTimeout(r, 0));
      sawUrlBeforeExit = s.row.url === "https://github.com/acme/app/actions/runs/77";
      onData("still polling\n");
      return 0;
    };
    const send = await runDeployStep({ step: "send", deploy: "dp-3", root: tmp(), profile: { command: "./release.sh" }, read: s.read, post: s.post, log: () => {}, exec, checkout: async (root: string) => ({ cwd: root, said: null, release: async () => {} }), head: () => ({ sha: "abc1234def", branch: "main" }) } as any);
    expect(send.code).toBe(0);
    expect(sawUrlBeforeExit).toBe(true);
    expect(s.posts.filter((p: any[]) => p[1].url).length).toBe(1);
  });

  // The server holds a failed deploy's commit back only when it tried the commit (deploySendHold.ts deployRan).
  test("a send whose command exits says the deploy tried its commit; one whose worktree never came says nothing", async () => {
    const s = fakeServer({ sha: "abc1234def", status: "running", run_id: "r" });
    const red = await runDeployStep({ step: "send", deploy: "dp-3", root: tmp(), profile: { command: "exit 5" }, read: s.read, post: s.post, report: s.post, log: () => {} });
    expect(red.code).toBe(5);
    expect(s.posts.filter(([, b]) => b.sent)).toEqual([["/cli/line/deploy/report", { deploy: "dp-3", status: "running", sent: true }]]);

    const busy = fakeServer({ sha: "abc1234def", status: "running", run_id: "r" });
    const r = await runDeployStep({ step: "send", deploy: "dp-3", root: tmp(), profile: { command: "./deploy.sh" }, read: busy.read, post: busy.post, report: busy.post, log: () => {}, checkout: async () => ({ error: "device busy: could not make worktree in time" }) } as any);
    expect(r.code).toBe(1);
    expect(busy.posts.filter(([, b]) => b.sent)).toEqual([]);
  });

  test("a full checkout or temporary disk stops Send before checkout and reports a movable failure", async () => {
    const original = diskProbe.read;
    const root = tmp();
    try {
      for (const full of [root, os.tmpdir()]) {
        diskProbe.read = dir => ({ free: (dir === full ? 1 : 50) * 1024 ** 3, size: 500 * 1024 ** 3 });
        const s = fakeServer({ sha: "abc1234def", status: "running", run_id: "r" });
        const result = await runDeployStep({ step: "send", deploy: "dp-3", root, profile: { command: "./release.sh" },
          read: s.read, post: s.post, checkout: async () => { throw new Error("started checkout"); } });
        expect(result.code).toBe(1);
        expect(result.note).toStartWith("device short of disk:");
        expect(s.posts.some(([, body]) => body.sent)).toBe(false);
        const returned = await returnDeploy({ deploy: "dp-3", runId: "r", note: result.note!, read: s.read,
          readRun: async () => ({ node_statuses: [{ node_id: "send", status: "failed" }] }),
          post: async (_, body) => {
            expect(body.note).toStartWith("Stopped at Send: device short of disk:");
            return { moved_to: "standby" };
          } });
        expect(returned.movedTo).toBe("standby");
      }
    } finally {
      diskProbe.read = original;
    }
  });

  test("a send that exits SEND_NOTHING_SENT (the CLI release's CI never answered) says it tried nothing", async () => {
    const s = fakeServer({ sha: "abc1234def", status: "running", run_id: "r" });
    const r = await runDeployStep({ step: "send", deploy: "dp-3", root: tmp(), profile: { command: "exit 75" }, read: s.read, post: s.post, report: s.post, log: () => {} });
    expect(r.code).toBe(75);
    expect(s.posts.filter(([, b]) => b.sent)).toEqual([]);
  });

  test("a sent report the server refuses is offered again, so a deploy that tried its commit is not read as never-ran", async () => {
    const s = fakeServer({ sha: "abc1234def", status: "running", run_id: "r" });
    let refusals = 2;
    const sentTries: number[] = [];
    const flaky: typeof s.post = async (p, b) => {
      if (b.sent) { sentTries.push(sentTries.length); if (refusals-- > 0) throw new Error("load shed"); }
      return s.post(p, b);
    };
    const waits: number[] = [];
    const r = await runDeployStep({ step: "send", deploy: "dp-3", root: tmp(), profile: { command: "exit 5" }, read: s.read, post: s.post, report: flaky, log: () => {}, sleep: async (ms) => { waits.push(ms); } });
    expect(r.code).toBe(5);
    expect(sentTries).toHaveLength(3);
    expect(waits).toHaveLength(2);
    expect(s.posts.filter(([, b]) => b.sent)).toHaveLength(1);
  });

  test("a step the profile leaves out passes with a note, and a red one fails with its tail", async () => {
    const s = fakeServer({ sha: "abc1234def", status: "running", run_id: "r" });
    const gate = await runDeployStep({ step: "gate", deploy: "dp-3", root: tmp(), profile: { command: "x" }, read: s.read, post: s.post, log: () => {} });
    expect(gate).toEqual({ code: 0, note: "No gate in [line.deploy]: Gate passes." });
    const live = await runDeployStep({ step: "live", deploy: "dp-3", root: tmp(), profile: { command: "x", live: "echo not yet >&2; exit 4" }, read: s.read, post: s.post, log: () => {} });
    expect(live.code).toBe(4);
    expect(live.note).toContain("not yet");
  });

  test("a failed send names its cause line from its whole output, and says on the deploy what it waits for", async () => {
    const s = fakeServer({ sha: "abc1234def", status: "running", run_id: "r" });
    const warns = Array.from({ length: 80 }, (_, i) => `npm warn deprecated pkg${i}@1.0.0: no longer supported, update to a newer version please`).join("\n");
    const script = `echo 'Waiting for the release in flight (runs 7)'; sleep 0.3; echo 'An account is required to proceed.'; cat <<'X'\n${warns}\nX\nexit 3`;
    const send = await runDeployStep({ step: "send", deploy: "dp-3", root: tmp(), profile: { command: script }, read: s.read, post: s.post, report: s.post, log: () => {} });
    expect(send.code).toBe(3);
    expect(send.note!.split("\n")[0]).toBe("exited 3: An account is required to proceed.");
    // The waiting line, then the line it moved on with, so the note never still says it waits.
    const notes = s.posts.filter(([p, b]) => p === "/cli/line/deploy/report" && b.note).map(([, b]) => b.note);
    expect(notes[0]).toBe("Waiting for the release in flight (runs 7)");
    expect(notes.length).toBe(2);
    expect(notes[1]).not.toMatch(/^Waiting/);
  });

  test("a model key in this shell does not reach a step", async () => {
    process.env.OPENROUTER_API_KEY = "sk-test-not-real";
    try {
      const s = fakeServer({ sha: "abc1234def", status: "running", run_id: "r" });
      const r = await runDeployStep({ step: "live", deploy: "dp-3", root: tmp(), profile: { command: "x", live: 'test -z "$OPENROUTER_API_KEY"' }, read: s.read, post: s.post, log: () => {} });
      expect(r.code).toBe(0);
    } finally {
      delete process.env.OPENROUTER_API_KEY;
    }
  });
});

describe("watch and return", () => {
  test("the watch station reports live with the profile's watch days", async () => {
    const s = fakeServer({ sha: "abc1234def", status: "running", carries: [{ task_id: "t" }] });
    expect(await watchDeploy({ deploy: "dp-3", watchDays: 7, read: s.read, post: s.post })).toContain("watched for 7 days");
    expect(s.posts[0][1]).toMatchObject({ status: "live", watch_days: 7 });
  });

  test("the watch station leaves a deploy a newer one carried closed", async () => {
    const s = fakeServer({ sha: "abc1234def", status: "cancelled", superseded_by: "dp-4" });
    expect(await watchDeploy({ deploy: "dp-3", watchDays: 7, read: s.read, post: s.post })).toContain("carried by dp-4");
    expect(s.posts).toEqual([]);
  });

  test("a failed step marks the deploy failed and files one finding per project, target and step", async () => {
    const s = fakeServer({ sha: "abc1234def", status: "running", project_id: "proj_1", url: "https://github.com/acme/app/actions/runs/42", carries: [{ task_id: "t", task_short_id: "ct-1", task_title: "Totals" }] });
    const run = { run: { node_statuses: [{ node_id: "ci", status: "completed" }, { node_id: "send", status: "completed" }, { node_id: "gate", status: "failed" }, { node_id: "returned", status: "running" }] } };
    const r = await returnDeploy({ deploy: "dp-3", runId: "r", note: "gate refused: 3 cases moved", scope: { workspace: "team", team_id: "team_1" }, read: s.read, readRun: async () => run, post: s.post });
    expect(r.step).toBe("gate");
    const [, failed] = s.posts.find(([p]) => p === "/cli/line/deploy/report")!;
    expect(failed).toMatchObject({ status: "failed" });
    expect(failed.note.split("\n")[0]).toBe("Stopped at Gate: gate refused: 3 cases moved");
    const [, signal] = s.posts.find(([p]) => p === "/cli/signal/add")!;
    expect(signal).toMatchObject({ source: "deploy", kind: "regression", issue: true, fingerprint: "deploy:proj_1:production:gate", title: "Deploy to production stopped at Gate", project: "proj_1", team_id: "team_1", evidence_url: "https://github.com/acme/app/actions/runs/42" });
    expect(signal.detail_md).toContain("ct-1 Totals");
    expect(signal.detail_md).toContain("3 cases moved");
  });

  test("a Send stopped by its commit's red CI fails the deploy and files no regression: CI reports its own red", async () => {
    const s = fakeServer({ sha: "abc1234def", status: "running", target: "cli" });
    const run = { run: { node_statuses: [{ node_id: "send", status: "failed" }] } };
    const note = `exited ${SEND_CI_RED}: release stopped: CI ended failure on abc1234def: nothing published\n...`;
    const r = await returnDeploy({ deploy: "dp-3", runId: "r", note, read: s.read, readRun: async () => run, post: s.post });
    expect(r).toEqual({ step: "send", signal: null });
    expect(s.posts.find(([p]) => p === "/cli/line/deploy/report")![1]).toMatchObject({ status: "failed" });
    expect(s.posts.some(([p]) => p === "/cli/signal/add")).toBe(false);
  });

  test("a Live whose GitHub run no runner took fails the deploy as one that tried nothing, and files no regression", async () => {
    const run = { run: { node_statuses: [{ node_id: "send", status: "completed" }, { node_id: "live", status: "failed" }] } };
    const why = "GitHub had no runner free for cut.yml: the run ended before any of its jobs started, so nothing was tried.";
    const s = fakeServer({ sha: "abc1234def", status: "running", target: "desktop" });
    // The step's own exit, as the station's note carries it.
    const step = await runDeployStep({ step: "live", deploy: "dp-3", root: tmp(), profile: { command: "x", live: `echo 'Waiting for a GitHub runner for cut.yml run 7'; sleep 0.3; echo '${why}'; exit ${LIVE_NO_RUNNER}` }, runId: "r", read: s.read, post: s.post, report: s.post, log: () => {} });
    expect(step.code).toBe(LIVE_NO_RUNNER);
    // A change run waiting on the deploy reads what it waits for from the deploy's note.
    expect(s.posts.some(([, b]) => b.note === "Waiting for a GitHub runner for cut.yml run 7")).toBe(true);
    s.posts.length = 0;
    expect(await returnDeploy({ deploy: "dp-3", runId: "r", note: step.note!, read: s.read, readRun: async () => run, post: s.post })).toEqual({ step: "live", signal: null });
    expect(s.posts).toHaveLength(1);
    expect(s.posts[0][1]).toMatchObject({ status: "failed", no_runner: true });
    expect(s.posts[0][1].note.split("\n")[0]).toBe(`Stopped at Live: ${why}`);
  });

  // dp-9543 and dp-9546, Dec 29: stopped by hand while they waited behind another run of the same commit, and recorded failed.
  test("a Gate whose run was cancelled before it rolled out ends the deploy cancelled, and files no regression", async () => {
    const run = { run: { node_statuses: [{ node_id: "send", status: "completed" }, { node_id: "gate", status: "failed" }] } };
    const gate = async (code: number, print = "echo '==> run dp-3: cancelled: stopped by Ana'; ") => {
      const s = fakeServer({ sha: "abc1234def", status: "running", target: "production" });
      const step = await runDeployStep({ step: "gate", deploy: "dp-3", root: tmp(), profile: { command: "x", gate: `${print}exit ${code}` }, runId: "r", read: s.read, post: s.post, log: () => {} });
      s.posts.length = 0;
      return { s, r: await returnDeploy({ deploy: "dp-3", runId: "r", note: step.note!, read: s.read, readRun: async () => run, post: s.post }) };
    };
    const { s, r } = await gate(DEPLOY_CANCELLED);
    expect(r).toEqual({ step: "gate", signal: null, cancelled: true });
    expect(s.posts).toHaveLength(1);
    expect(s.posts[0][1]).toMatchObject({ status: "cancelled" });
    expect(s.posts[0][1].note.split("\n")[0]).toBe("Stopped at Gate: ==> run dp-3: cancelled: stopped by Ana");
    // A step that says nothing before it exits is cancelled too.
    const quiet = await gate(DEPLOY_CANCELLED, "");
    expect(quiet.r).toEqual({ step: "gate", signal: null, cancelled: true });
    expect(quiet.s.posts.map(([p, b]) => [p, b.status])).toEqual([["/cli/line/deploy/report", "cancelled"]]);
    // Any other exit is still a failure the line hears of.
    const failed = await gate(3);
    expect(failed.s.posts[0][1]).toMatchObject({ status: "failed" });
    expect(failed.s.posts.some(([p]) => p === "/cli/signal/add")).toBe(true);
  });

  test("Linux gets only the remaining Send time and a claim hands the wait to Live", async () => {
    const graph = parseWorkflowSource(BUILTIN_WORKFLOW_TEMPLATES["line-deploy"]);
    expect(graph.nodes.get("send")!.timeout! * 1000).toBe(CLI_SEND_MS);
    for (const publishing of [true, false]) {
      let now = 60 * 60_000;
      const read = async () => ({ status: "running", publishing, finalize_deadline: 85 * 60_000 });
      const code = await awaitFinalize("dp-2", read, () => now, async ms => { now += ms; });
      expect(now).toBe(85 * 60_000);
      expect(code).toBe(publishing ? FINALIZE_PUBLISHING : 1);
    }
    expect(await awaitFinalize("dp-2", async () => ({ status: "live" }))).toBe(0);
    expect(await awaitFinalize("dp-2", async () => ({ status: "failed" }))).toBe(1);
  });

  test("a cut asks for Linux again while the release before it publishes, and says so once", async () => {
    const answers: Array<string | { waiting: string }> = [{ waiting: "dp-1" }, { waiting: "dp-1" }, "dp-4"];
    const said: string[] = [];
    let slept = 0;
    expect(await askFinalize(async () => answers.shift()!, (l) => said.push(l), async () => { slept++; })).toBe("dp-4");
    expect(said).toEqual(["Waiting for dp-1, the release before this one, to publish"]);
    expect(slept).toBe(2);
  });

  test("a timed-out Mac files no failure while Linux owns publication", async () => {
    const s = fakeServer({ status: "running" });
    const run = { run: { node_statuses: [{ node_id: "send", status: "failed" }] } };
    const result = await returnDeploy({ deploy: "dp-3", runId: "r", read: s.read, readRun: async () => run,
      post: async (path, body) => { await s.post(path, body); return { status: "running", waiting_for: "dp-4" }; } });
    expect(result).toEqual({ step: "send", signal: null, waitingFor: "dp-4" });
    expect(s.posts.map(([path]) => path)).toEqual(["/cli/line/deploy/report"]);
  });

  test("a Send the server moved to a standby machine files nothing: it did not fail", async () => {
    const s = fakeServer({ sha: "abc1234def", status: "running" });
    const post = async (p: string, body: Record<string, unknown>) => (p === "/cli/line/deploy/report" ? (await s.post(p, body), { short_id: "dp-3", status: "requested", moved_to: "union-line-5" }) : s.post(p, body));
    const run = { run: { node_statuses: [{ node_id: "send", status: "failed" }] } };
    const r = await returnDeploy({ deploy: "dp-3", runId: "r", note: "device short of memory: could not make worktree deploy-production in time", read: s.read, readRun: async () => run, post });
    expect(r).toEqual({ step: "send", signal: null, movedTo: "union-line-5" });
    expect(s.posts.map(([p]) => p)).toEqual(["/cli/line/deploy/report"]);
  });

  test("the finding is filed in the deploy's own team, not the runner's personal workspace", async () => {
    const run = { run: { node_statuses: [{ node_id: "send", status: "failed" }] } };
    const s = fakeServer({ sha: "abc1234def", status: "running", team_id: "team_codecast", workspace: "team:team_codecast" });
    await returnDeploy({ deploy: "dp-3", runId: "r", scope: {}, read: s.read, readRun: async () => run, post: s.post });
    expect(s.posts.find(([p]) => p === "/cli/signal/add")![1]).toMatchObject({ workspace: "team", team_id: "team_codecast" });
    const other = fakeServer({ sha: "abc1234def", status: "running", team_id: "team_codecast", workspace: "team:team_codecast" });
    await returnDeploy({ deploy: "dp-3", runId: "r", scope: { workspace: "team", team_id: "team_default" }, read: other.read, readRun: async () => run, post: other.post });
    expect(other.posts.find(([p]) => p === "/cli/signal/add")![1]).toMatchObject({ workspace: "team", team_id: "team_codecast" });
  });

  test("a deploy private to its owner inside a team files its failure privately, never in the team", async () => {
    const run = { run: { node_statuses: [{ node_id: "send", status: "failed" }] } };
    const s = fakeServer({ sha: "abc1234def", status: "running", team_id: "team_codecast", workspace: "user:owner_1" });
    await returnDeploy({ deploy: "dp-3", runId: "r", scope: { workspace: "team", team_id: "team_codecast" }, read: s.read, readRun: async () => run, post: s.post });
    const [, signal] = s.posts.find(([p]) => p === "/cli/signal/add")!;
    expect(signal.workspace).toBe("personal");
    expect(signal.team_id).toBeUndefined();
  });

  test("a stop's headline is the step's own cause line, not the warnings around it", async () => {
    const s = fakeServer({ sha: "abc1234def", status: "running" });
    const run = { run: { node_statuses: [{ node_id: "send", status: "failed" }] } };
    await returnDeploy({ deploy: "dp-3", runId: "r", note: "npm warn x\nError: channel:list failed\nAn account is required\nexited 1: An account is required", read: s.read, readRun: async () => run, post: s.post });
    const [, failed] = s.posts.find(([p]) => p === "/cli/line/deploy/report")!;
    expect(failed.note.split("\n")[0]).toBe("Stopped at Send: An account is required");
    const bare = fakeServer({ sha: "abc1234def", status: "running" });
    await returnDeploy({ deploy: "dp-3", runId: "r", read: bare.read, readRun: async () => run, post: bare.post });
    expect(bare.posts.find(([p]) => p === "/cli/line/deploy/report")![1].note).toBe("Stopped at Send.");
  });

  test("the failed step is the last failed station before Returned", () => {
    expect(failedStep([{ node_id: "ci", status: "failed" }, { node_id: "ci", status: "completed" }, { node_id: "live", status: "failed" }])).toBe("live");
    expect(failedStep([])).toBeNull();
    expect(deployFailureSignal({ short_id: "dp-1", target: "backend" }, null, null).fingerprint).toBe("deploy:workspace:backend:step");
  });
});

describe("following the deploy path's own run", () => {
  const jobs = (...j: Array<[string, string, string | null]>) => j.map(([name, status, conclusion]) => ({ name, status, conclusion, databaseId: 7 }));

  test("named jobs pass when they pass, fail when one fails, and wait otherwise", () => {
    expect(jobsVerdict(jobs(["gate", "completed", "success"], ["evals", "completed", "success"]), ["gate", "evals"], false).state).toBe("passed");
    // A gate that failed leaves the rollout job skipped: the run ends failed, and no rollout happened.
    expect(jobsVerdict(jobs(["deploy", "completed", "skipped"]), ["deploy"], true, "failure")).toMatchObject({ state: "failed", detail: "deploy was skipped: the run ended failure, so a job it needs did not pass" });
    // While the run goes on (Acme's finalize runs after a failed deploy), a skip cannot be told apart yet.
    expect(jobsVerdict(jobs(["deploy", "completed", "skipped"]), ["deploy"], false).state).toBe("waiting");
    // A job its workflow chose not to run (its if: said no) in a run that passed: passed, and said.
    expect(jobsVerdict(jobs(["gate", "completed", "skipped"], ["evals", "completed", "success"]), ["gate", "evals"], true, "success")).toEqual({ state: "passed", detail: "gate: skipped by the workflow, evals: success" });
    expect(jobsVerdict(jobs(["deploy", "completed", "cancelled"]), ["deploy"], true, "cancelled").state).toBe("failed");
    expect(jobsVerdict(jobs(["gate", "completed", "success"], ["evals", "in_progress", null]), ["gate", "evals"], false).state).toBe("waiting");
    expect(jobsVerdict(jobs(["gate", "completed", "failure"]), ["gate", "evals"], false)).toMatchObject({ state: "failed" });
    expect(jobsVerdict(jobs(["gate", "completed", "success"]), ["gate", "evals"], true)).toMatchObject({ state: "failed", detail: "the run finished with no job named evals" });
  });

  test("follow polls the run until its jobs settle, and prints a failed job's log", async () => {
    const views = [
      { status: "in_progress", jobs: jobs(["deploy", "queued", null]) },
      { status: "completed", jobs: jobs(["deploy", "completed", "failure"]) },
    ];
    const calls: string[][] = [];
    const out: string[] = [];
    const gh = (args: string[]) => { calls.push(args); return args.includes("--log-failed") ? { code: 0, out: "verify: health never reported the sha" } : { code: 0, out: JSON.stringify(views.shift()) }; };
    const code = await followJobs({ url: "https://github.com/acme/app/actions/runs/42", jobs: ["deploy"], gh, sleep: async () => {}, log: (l) => out.push(l) });
    expect(code).toBe(1);
    expect(calls[0]).toEqual(["run", "view", "42", "--repo", "acme/app", "--json", "status,conclusion,jobs"]);
    expect(out.join("\n")).toContain("health never reported the sha");
    expect(await followJobs({ url: null, jobs: ["deploy"], gh, log: () => {} })).toBe(1);
  });

  test("follow: a job the workflow skipped in a run that passed passes and says so; one the run failed past fails", async () => {
    const view = (conclusion: string, jobs: Array<[string, string]>) => JSON.stringify({ status: "completed", conclusion, jobs: jobs.map(([name, c]) => ({ name, status: "completed", conclusion: c })) });
    const out: string[] = [];
    const passed = await followJobs({ url: "https://github.com/acme/app/actions/runs/7", jobs: ["gate", "evals"], gh: () => ({ code: 0, out: view("success", [["gate", "skipped"], ["evals", "success"]]) }), sleep: async () => {}, log: (l) => out.push(l) });
    expect(passed).toBe(0);
    expect(out).toEqual(["gate: skipped by the workflow, evals: success"]);
    const failed = await followJobs({ url: "https://github.com/acme/app/actions/runs/7", jobs: ["deploy"], gh: () => ({ code: 0, out: view("failure", [["gate", "failure"], ["deploy", "skipped"]]) }), sleep: async () => {}, log: (l) => out.push(l) });
    expect(failed).toBe(1);
    expect(out.at(-1)).toBe("deploy was skipped: the run ended failure, so a job it needs did not pass");
  });

  test("ci waits for the named workflow's newest finished run on the sha", async () => {
    const lists = [[], [{ status: "completed", conclusion: "success", url: "https://ci/1", startedAt: "2026-10-22T10:00:00Z" }]];
    const code = await waitForCi({ sha: "abc1234def", workflow: "ci.yml", repo: "acme/app", gh: () => ({ code: 0, out: JSON.stringify(lists.shift()) }), sleep: async () => {}, log: () => {} });
    expect(code).toBe(0);
    const red = await waitForCi({ sha: "abc1234def", workflow: "ci.yml", repo: "acme/app", gh: () => ({ code: 0, out: JSON.stringify([{ status: "completed", conclusion: "failure", url: "https://ci/2", startedAt: "x" }]) }), sleep: async () => {}, log: () => {} });
    expect(red).toBe(1);
  });
});

describe("a deploy.toml written for a newer cast", () => {
  test("its unknown keys are named, and the targets still read", async () => {
    const { parseDeployTargetsText, deployTargetWarnings } = await import("./workspace/deployTargetsFile");
    const entries = parseDeployTargetsText(`[[target]]\nname = "production"\nrun = "./deploy.sh"\ncanary = "x"\n`, []);
    expect(entries.map((e) => e.target.name)).toEqual(["production"]);
    expect(deployTargetWarnings(entries)).toEqual([".codecast/deploy.toml: target production: 'canary' is not a key this cast reads, so it is ignored (a newer cast's step? cast update; a typo? fix it)"]);
  });
});

// `cast deploy --sha 3117e08fd` once made dp-2322 of main's head: the request named no sha, and the first step took
// origin's head. A deploy that names its sha runs every step on it.
describe("a deploy pinned to a commit", () => {
  test("every step, CI first, runs on the deploy's own sha, not origin's head", async () => {
    const s = fakeServer({ sha: "3117e08fd0000000000000000000000000000000", status: "requested" });
    const ran: string[] = [];
    const exec = async (cmd: string, env: NodeJS.ProcessEnv) => { ran.push(`${cmd} | ${env.CAST_DEPLOY_SHA}`); return 0; };
    const head = () => ({ sha: "cd98ab98c0000000000000000000000000000000", branch: "main" });
    for (const step of ["ci", "send"] as const) {
      await runDeployStep({ step, deploy: "dp-3", root: tmp(), profile: { command: "./send.sh $sha", ci: "cast line deploy ci --sha $sha" }, read: s.read, post: s.post, exec, head, log: () => {} });
    }
    expect(ran).toEqual([
      "cast line deploy ci --sha '3117e08fd0000000000000000000000000000000' | 3117e08fd0000000000000000000000000000000",
      "./send.sh '3117e08fd0000000000000000000000000000000' | 3117e08fd0000000000000000000000000000000",
    ]);
    expect(s.posts.find(([p]) => p === "/cli/line/deploy/report")?.[1]).toMatchObject({ status: "running", sha: "3117e08fd0000000000000000000000000000000" });
  });

  test("cast deploy --sha asks for that commit; with none, the server sends main's head", () => {
    expect(releaseRequest("acme/app", "cli", "3117e08fd0000000000000000000000000000000", false)).toEqual({ repository: "acme/app", target: "cli", action: "deploy", sha: "3117e08fd0000000000000000000000000000000" });
    expect(releaseRequest("acme/app", "web", null, true)).toEqual({ repository: "acme/app", target: "web", action: "deploy", here: true });
  });

  test("the named commit is read in full, and refused when it is not on origin's default branch", () => {
    const root = fs.realpathSync(tmp());
    const git = (...a: string[]) => spawnSync("git", ["-C", root, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf8" }).stdout.trim();
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "a");
    const a = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", a);
    git("checkout", "-q", "-b", "side");
    git("commit", "-q", "--allow-empty", "-m", "b");
    const b = git("rev-parse", "HEAD");
    expect(pinnedSha(root, a.slice(0, 9), "main")).toEqual({ sha: a });
    expect(pinnedSha(root, b.slice(0, 9), "main")).toEqual({ error: `${b.slice(0, 10)} is not on origin/main: a deploy makes a commit of the default branch live, so land it there first` });
    expect(pinnedSha(root, "0123456789", "main")).toEqual({ error: "0123456789 is not a commit in this checkout: fetch it, or name it by a longer sha" });
  });
});

describe("a release with no --sha", () => {
  test("pins the head it was planned at for a target whose command takes $sha, and nothing else", () => {
    const planned = "b".repeat(40);
    expect(requestShaFor({ command: "./deploy.sh --sha $sha" }, { pinned: null, planned, carrying: false })).toBe(planned);
    // Sends the tree it runs in: it ships what it holds, so pinning would only refuse it.
    expect(requestShaFor({ command: "scripts/cut-cli-release.sh" }, { pinned: null, planned, carrying: false })).toBeNull();
    // A change flow's Deploy: main's head, whatever it carries.
    expect(requestShaFor({ command: "./deploy.sh --sha $sha" }, { pinned: null, planned, carrying: true })).toBeNull();
    // --sha names the commit for every target; the server refuses a tree-sending one it cannot send.
    expect(requestShaFor({ command: "scripts/cut-cli-release.sh" }, { pinned: "c".repeat(40), planned, carrying: false })).toBe("c".repeat(40));
  });

  test("a head codecast has not read yet is asked for again, up to the wait; any other refusal is not", async () => {
    let t = 0;
    let calls = 0;
    const log: string[] = [];
    const notYet = new Error("bbbb is not a commit on acme/app's default branch as codecast has read it: push it ...");
    const ask = async () => { calls++; if (calls < 3) throw notYet; return { short_id: "dp-9" }; };
    expect(await askUntilRead(ask, { sleep: async (ms) => { t += ms; }, now: () => t, log: (l) => log.push(l) })).toEqual({ short_id: "dp-9" });
    expect([calls, t, log.length]).toEqual([3, 20_000, 1]);
    t = 0;
    await expect(askUntilRead(async () => { throw notYet; }, { sleep: async (ms) => { t += ms; }, now: () => t })).rejects.toThrow("as codecast has read it");
    expect(t).toBe(120_000);
    let other = 0;
    await expect(askUntilRead(async () => { other++; throw new Error("dp-8 is already going out to cli"); }, { sleep: async () => {}, now: () => 0 })).rejects.toThrow("already going out");
    expect(other).toBe(1);
  });
});

describe("cast line deploy show", () => {
  const base = { short_id: "dp-9", target: "backend", sha: "7975db5eed352f8839223ea71023225380a5af86", status: "live", live_at: 1, trigger: "outside", source: "cast ship mark", started_by: { name: "Dev" }, carries: [] };

  test("a push from uncommitted files says so, with where it came from and what it changed", () => {
    const text = formatDeploy({ ...base, dirty: 78, pushed_via: "deploy.sh", machine: "MacBook-Pro-182", adds: ["table:voiceprints", "index:voiceprints.by_user"], drops: ["fn:old:gone"] });
    expect(text).toContain("pushed by deploy.sh on MacBook-Pro-182 · 78 uncommitted files went out with 7975db5");
    expect(text).toContain("added 2\n  table:voiceprints\n  index:voiceprints.by_user");
    expect(text).toContain("dropped 1\n  fn:old:gone");
  });

  test("a clean deploy reads as before", () => {
    const text = formatDeploy(base);
    expect(text).not.toContain("pushed");
    expect(text).not.toContain("added");
    // It carried none of the line's fixes, which is no fact worth a line.
    expect(text).not.toContain("carried");
  });

  // dp-3559 read "desktop dc7dd63884 … carried 0 / commits 1 929c5d8": its one commit is the range's only one touching desktop.
  test("its commits say which range they came from and that they touch its target", () => {
    const text = formatDeploy({ ...base, target: "desktop", sha: "dc7dd638840ff3a1", previous_sha: "e0c6aad7a", commits: [{ sha: "929c5d8d44806d1b", subject: "fix red Desktop CI" }] });
    expect(text).toContain("1 commit in e0c6aad..dc7dd63 touches desktop\n  929c5d8  fix red Desktop CI");
    expect(formatDeploy({ ...base, carries: [{ task_short_id: "ct-1", how: "fixed", task_title: "x" }] })).toContain("carried 1\n  ct-1  fixed  x");
  });

  // dp-3857 printed "CI done · Send failed · Back to the line done" and never why; its note held the Expo line.
  test("a failed deploy leads with the cause line its note holds, past the send's progress output", () => {
    const note = "Stopped at Send.\n characters cut …\n\rUpdating files: 100% (14513/14513), done.\n\n$ bash patches/fix.sh\n    Error: channel:list command failed.\nAn Expo user account is required to proceed.\n^\n\nSyntaxError: Unexpected token\nexited 1";
    const steps = [{ id: "ci", status: "completed" }, { id: "send", status: "failed" }, { id: "returned", status: "completed" }];
    const lines = formatDeploy({ ...base, status: "failed", live_at: null, note, steps }).split("\n");
    expect(lines[1]).toBe("Stopped at Send: An Expo user account is required to proceed.");
    expect(lines).toContain("CI done · Send failed · Back to the line done");
    // A live deploy's note is no failure.
    expect(formatDeploy({ ...base, note: "recorded by the marker" })).not.toContain("recorded by");
  });

  test("a long list is cut at twenty", () => {
    const adds = Array.from({ length: 25 }, (_, i) => `fn:m:f${i}`);
    expect(formatDeploy({ ...base, adds })).toContain("… and 5 more");
  });
});

describe("cast line deploy targets", () => {
  const NOW = 1_700_000_000_000;
  const queue = { known: true, commits: 0, untouched: 0, groups: [], shown: 0, head_ci: "passed" };
  const live = { short_id: "dp-9", sha: "7975db5eed352f88", live_at: NOW - 3_600_000, created_at: NOW - 3_600_000 };
  const push = { sha: "1a2b3c4d5e", machine: "ana-mac", by: "Ana", at: NOW - 3 * 60_000, dirty: 2, adds_count: 0, drops_count: 0 };

  test("a dev push on top of the live deploy reads as one line under it", () => {
    const lines = formatTargets({ targets: [{ name: "backend", live, open: null, queue, dev_push: push }] }, NOW).split("\n");
    expect(lines[0]).toStartWith("backend  live: dp-9 7975db5ee");
    expect(lines[1]).toBe("  uncommitted push · ana-mac · Ana · 3m ago · 2 files");
    expect(lines[2]).toBe("  nothing waiting");
  });

  test("commits on main that touch none of a target's paths are counted in agreement", () => {
    const line = (untouched: number) => formatTargets({ targets: [{ name: "web", live, open: null, queue: { ...queue, untouched } }] }, NOW).split("\n")[1];
    expect(line(1)).toBe("  nothing waiting (1 commit on main touches none of its paths)");
    expect(line(3)).toBe("  nothing waiting (3 commits on main touch none of its paths)");
  });

  // dp-3856 was sending the cli queue while targets listed its commits as waiting.
  test("what an open deploy is sending is going out, not waiting; only what is newer waits", () => {
    const c = (n: number, at: number) => ({ sha: `${n}`.repeat(12), subject: `change ${n}`, at, main_at: at, ci: "passed", tasks: [], session: null, conversation_id: null });
    const commits = [c(4, NOW - 1_000), c(3, NOW - 2_000), c(2, NOW - 3_000)];
    const q = { known: true, commits: 5, untouched: 0, groups: [{ key: "none", session: null, ci: "passed", commits }], shown: 3, head_ci: "passed", head_sha: commits[0].sha };
    const open = { short_id: "dp-10", status: "running", sha: commits[1].sha, created_at: NOW - 500 };
    const text = formatTargets({ targets: [{ name: "cli", live: { ...live, status: "live" }, open, queue: q, history: [], dev_push: null }] }, NOW);
    expect(text).toContain("  4 commits going out in dp-10\n  1 commit waiting, CI on main's head passed");
    expect(text).toContain("444444444 passed  change 4");
    expect(text).not.toContain("change 3");
    // At main's head it sends everything.
    expect(formatTargets({ targets: [{ name: "cli", live, open: { ...open, sha: commits[0].sha }, queue: q, history: [], dev_push: null }] }, NOW)).toContain("  5 commits going out in dp-10\n  nothing else waiting");
    // With nothing going out, all of it waits, the unlisted counted as older.
    const idle = formatTargets({ targets: [{ name: "cli", live, open: null, queue: q, history: [], dev_push: null }] }, NOW);
    expect(idle).toContain("  5 commits waiting");
    expect(idle).toContain("    +2 older");
  });

  // cli dp-3802 went out at b8193372b, a head touching none of cli's paths: its records name what it sends.
  test("an open deploy at a head touching none of the target's paths sends the commits its records name", () => {
    const c1 = { sha: "c1".repeat(6), subject: "change 1", at: NOW - 3_000, main_at: NOW - 3_000, ci: "passed", tasks: [], session: null, conversation_id: null };
    const q = { known: true, commits: 1, untouched: 2, groups: [{ key: "none", session: null, ci: "passed", commits: [c1] }], shown: 1, head_ci: "passed", head_sha: "h2".repeat(6) };
    const open = { short_id: "dp-11", status: "running", sha: "h1".repeat(6), created_at: NOW - 500, commit_rows: [{ sha: c1.sha }] };
    const text = formatTargets({ targets: [{ name: "cli", live, open, queue: q, history: [{ ...open, commit_rows: undefined }], dev_push: null }] }, NOW);
    expect(text).toContain("  1 commit going out in dp-11\n  nothing else waiting");
    // An older server's open row names no commits: it reads as before.
    expect(formatTargets({ targets: [{ name: "cli", live, open: { ...open, commit_rows: undefined }, queue: q, history: [], dev_push: null }] }, NOW)).toContain("  1 commit waiting");
  });

  // Production was paused from 15:05Z on Dec 23 and this printed only "4 commits waiting, CI on main's head passed".
  test("waiting commits say why they wait: the pause, or what the automatic deploy last said", () => {
    const q = { ...queue, commits: 4, shown: 0 };
    const t = { name: "production", repository: "acme/app", runs: "here", policy: "auto", live, open: null, queue: q, dev_push: null, auto_held: { why: "dp-8 failed on 1a2b3c4", at: NOW - 2 * 3_600_000 }, behind: null };
    const pause = { repository: "acme/app", by: "Ana", reason: "work goes out in batches", at: NOW - 3 * 3_600_000, lifts: "Ana lifts it.", rollback: null, until: null };
    const unknown = formatTargets({ targets: [{ ...t, queue: { ...q, known: false, commits: 0, shown: 0, groups: [] }, auto_held: { why: "main is being read back from GitHub", at: NOW - 60_000 } }] }, NOW);
    expect(unknown).toContain("waiting: unknown");
    expect(unknown).toContain("not sent: main is being read back from GitHub (since 1m ago)");
    const paused = formatTargets({ targets: [t, { ...t, name: "box", runs: "push", policy: "press", auto_held: null }], productions: [{ repository: "acme/app", pause }] }, NOW);
    expect(paused).toStartWith("acme/app: production paused by Ana: work goes out in batches. Ana lifts it. Paused 3h ago");
    expect(paused.match(/held: production is paused/g)).toHaveLength(1);
    expect(paused).not.toContain("not sent");
    const open = formatTargets({ targets: [{ ...t, behind: { sha: "9f8e7d6c5b4a", passed_at: NOW - 4 * 3_600_000, running: live.sha, told_at: NOW } }], productions: [{ repository: "acme/app", pause: null }] }, NOW);
    expect(open).not.toContain("paused");
    expect(open).toContain("  not sent: dp-8 failed on 1a2b3c4 (since 2h ago)\n  behind main past its deadline: 9f8e7d6c5 passed CI 4h ago");
  });

  test("with no dev push, nothing is added", () => {
    expect(formatTargets({ targets: [{ name: "backend", live, open: null, queue, dev_push: null }] }, NOW)).not.toContain("push");
  });

  test("what the push added and dropped, and a clean tree's sha", () => {
    expect(devPushLine({ ...push, by: null, adds_count: 1, drops_count: 2 }, NOW)).toBe("uncommitted push · ana-mac · 3m ago · 2 files · added 1 · dropped 2");
    expect(devPushLine({ ...push, dirty: 0, at: NOW - 5_000 }, NOW)).toBe("dev push of 1a2b3c4 · ana-mac · Ana · just now");
  });
});
