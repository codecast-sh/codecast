import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "./proc.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { strictStub } from "./test-helpers/strictStub.js";
import { isolateCodecastDir, realCodecastDir } from "./test-helpers/codecastDir.js";
import { deployHostLogFile, deployHostPidFile, deployLaunchLog, deployPaneCommand, deployPaneName, startLineDeploy, type DeployPanes } from "./lineDeployRunner.js";
import { currentRunnerPid, RUNNER_EXIT_MARK } from "./workflow/runResume.js";

// ct-112276: the daemon ran a claimed deploy as its own child, so a daemon restart (launchd on every source edit on
// Ashot's Main Mac) killed the release mid-Send twice on Dec 15 (dp-5944, dp-5962), and the resume then found no runner
// and refused Send. The run now lives in a tmux pane, and the process there reports its exit.

const FIXTURE = path.join(import.meta.dir, "test-helpers", "lineDeployHostFixture.ts");
const hasTmux = spawnSync("tmux", ["-V"], { env: { ...process.env } }).status === 0;
const cleanup: Array<() => void> = [];
// The host's pid file and log live in the state dir: a fresh one for this file, handed to the fixture's daemon and host through CODECAST_DIR.
let home = "";
beforeAll(() => { const isolated = isolateCodecastDir("ct112276-home-"); home = isolated.dir; cleanup.push(() => isolated.restore()); });
afterAll(() => { for (const c of cleanup.reverse()) try { c(); } catch { /* gone */ } });

async function stubDeployServer() {
  const bodies: any[] = [];
  const server = Bun.serve({ port: 0, async fetch(req) { bodies.push(structuredClone(await req.json())); return new Response("{}", { status: 200 }); } });
  cleanup.push(() => server.stop(true));
  return { siteUrl: `http://127.0.0.1:${server.port}`, bodies };
}

/** A daemon (the fixture) that took line_deploy for `deploy`, in a process group of its own so the test can take the whole group down as launchd does. */
async function daemonTakes(deploy: string, extra: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct112276-"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ct112276-root-"));
  cleanup.push(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); });
  const { siteUrl, bodies } = await stubDeployServer();
  const runId = `run_${deploy.replace("-", "")}x`;
  expect(path.resolve(home)).not.toBe(realCodecastDir());
  const env = { ...process.env, CODECAST_DIR: home, FIX_DIR: dir, FIX_SITE: siteUrl, FIX_TOKEN: "token-x", FIX_RUN_ID: runId, ...extra };
  const daemon = spawn(process.execPath, [FIXTURE, "daemon", deploy, root], { env, stdio: "ignore", detached: true });
  const exited = new Promise<void>((r) => daemon.on("exit", () => r()));
  cleanup.push(() => { try { process.kill(-daemon.pid!, "SIGKILL"); } catch { /* gone */ } });
  cleanup.push(() => spawnSync("tmux", ["kill-session", "-t", `=${deployPaneName(deploy)}`], { env: { ...process.env } }));
  await pollUntil(() => fs.existsSync(path.join(dir, "run.pid")), `${deploy}'s run to start`, { ms: 20_000 });
  const runPid = Number(fs.readFileSync(path.join(dir, "run.pid"), "utf-8"));
  /** launchd stopping the daemon's job: SIGKILL to its whole process group. */
  const killDaemon = async () => { process.kill(-daemon.pid!, "SIGKILL"); await exited; };
  const release = () => fs.writeFileSync(path.join(dir, "go"), "");
  return { dir, root, bodies, runId, runPid, killDaemon, release };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe.skipIf(!hasTmux)("a deploy the daemon started outlives the daemon (ct-112276)", () => {
  test("the daemon's whole process group dies mid-run; the run goes on and its failed exit reaches the deploy with the tail", async () => {
    const d = await daemonTakes("dp-91001");
    await d.killDaemon();
    expect(alive(d.runPid)).toBe(true);
    // The daemon's resume after the restart: the line-deploy run's runner is alive, so the sweep leaves it (no SEND_NOT_RESUMED).
    expect(currentRunnerPid(d.runId, undefined)).toBe(d.runPid);
    d.release();
    await pollUntil(() => d.bodies.length > 0, "the exit report", { ms: 20_000 });
    expect(d.bodies).toHaveLength(1);
    expect(d.bodies[0]).toMatchObject({ api_token: "token-x", deploy: "dp-91001", exited: 1 });
    expect(d.bodies[0].output).toContain("Running ./app/deploy.sh\n");
    expect(d.bodies[0].output).toContain("wrangler: command not found");
    expect(d.bodies[0].note).toContain("wrangler: command not found");
    const log = fs.readFileSync(deployHostLogFile("dp-91001"), "utf-8");
    expect(log).toContain("[LINE] Deploy dp-91001: exit 1");
    expect(log).toContain("  | Error: app/deploy.sh: line 12: wrangler: command not found");
    // Once the runner really is gone, the resume sees no runner, so a Send it died in is still refused.
    await pollUntil(() => !alive(d.runPid) && !fs.existsSync(deployHostPidFile("dp-91001")), "the host to let go of the deploy", { ms: 10_000 });
    expect(currentRunnerPid(d.runId, undefined)).toBeNull();
  }, 60_000);

  test("a run that succeeds after the daemon died ends its pane and reports nothing, as before", async () => {
    const d = await daemonTakes("dp-91002", { FIX_EXIT: "0" });
    await d.killDaemon();
    expect(alive(d.runPid)).toBe(true);
    d.release();
    await pollUntil(() => fs.existsSync(deployHostLogFile("dp-91002")) && fs.readFileSync(deployHostLogFile("dp-91002"), "utf-8").includes("exit 0"), "the host's exit 0", { ms: 20_000 });
    await pollUntil(() => spawnSync("tmux", ["has-session", "-t", `=${deployPaneName("dp-91002")}`], { env: { ...process.env } }).status !== 0, "the pane to close with the run", { ms: 10_000 });
    expect(d.bodies).toEqual([]);
  }, 60_000);

  test("a second line_deploy for a deploy whose run is alive starts nothing, from a new daemon as from the same one", async () => {
    const d = await daemonTakes("dp-91003");
    await d.killDaemon();
    const panes = strictStub<DeployPanes>("panes", { cast: ["cast"] });
    const reply = await startLineDeploy(JSON.stringify({ deploy: "dp-91003", root: d.root }), { siteUrl: "http://127.0.0.1:1", token: "t", log: () => {}, runCast: async () => { throw new Error("must not run"); }, panes });
    expect(reply.accepted).toBe("dp-91003");
    expect(reply.running).toBeGreaterThan(0);
    d.release();
    await pollUntil(() => d.bodies.length > 0, "the one exit report", { ms: 20_000 });
    expect(d.bodies).toHaveLength(1);
  }, 60_000);
});

describe("startLineDeploy with panes", () => {
  const fakePanes = (pane: { command: string; runner?: boolean; createdS: number } | null) => {
    const calls: unknown[][] = [];
    const panes: DeployPanes = { pane: () => pane, start: async (n, cwd, argv) => { calls.push(["start", n, cwd, argv]); }, kill: (n) => { calls.push(["kill", n]); }, cast: ["/opt/cast"], env: { PATH: "/usr/bin:/bin" } };
    return { panes, calls };
  };
  const noRun = async () => { throw new Error("must not run under the daemon"); };

  test("starts the run as its pane's own command, with the checkout and PATH, nothing typed", async () => {
    const { panes, calls } = fakePanes(null);
    const root = os.tmpdir();
    expect(await startLineDeploy(JSON.stringify({ deploy: "dp-12", root }), { siteUrl: "http://127.0.0.1:1", token: "t", log: () => {}, runCast: noRun, panes })).toEqual({ accepted: "dp-12", pane: "wf-dp-12" });
    expect(calls).toEqual([["start", "wf-dp-12", root, deployPaneCommand(["/opt/cast"], "dp-12", { CODECAST_CWD: root, PATH: "/usr/bin:/bin" })]]);
    expect((calls[0]![3] as string[]).slice(6)).toEqual(["/usr/bin/env", `CODECAST_CWD=${root}`, "PATH=/usr/bin:/bin", "/opt/cast", "line", "deploy", "hosted", "dp-12"]);
  });

  test("a pane still starting its host, or running it, is left alone", async () => {
    for (const pane of [{ command: "bash", createdS: 1000 }, { command: "bun", createdS: 0 }, { command: "sh", runner: true, createdS: 0 }]) {
      const { panes, calls } = fakePanes(pane);
      expect(await startLineDeploy(JSON.stringify({ deploy: "dp-12", root: os.tmpdir() }), { siteUrl: "http://127.0.0.1:1", token: "t", log: () => {}, runCast: noRun, panes, nowS: () => 1010 })).toEqual({ accepted: "dp-12", pane: "wf-dp-12" });
      expect(calls).toEqual([]);
    }
  });

  test("a pane its host left at a bare shell is replaced", async () => {
    const { panes, calls } = fakePanes({ command: "zsh", createdS: 0 });
    await startLineDeploy(JSON.stringify({ deploy: "dp-12", root: os.tmpdir() }), { siteUrl: "http://127.0.0.1:1", token: "t", log: () => {}, runCast: noRun, panes, nowS: () => 10_000 });
    expect(calls.map((c) => c[0])).toEqual(["kill", "start"]);
  });

  test("a pane that cannot start leaves the run to the daemon, which still reports its exit", async () => {
    const bodies: any[] = [];
    const server = Bun.serve({ port: 0, async fetch(req) { bodies.push(structuredClone(await req.json())); return new Response("{}"); } });
    try {
      const panes: DeployPanes = { pane: () => null, start: async () => { throw new Error("no server running"); }, kill: () => {}, cast: ["cast"] };
      await startLineDeploy(JSON.stringify({ deploy: "dp-15", root: os.tmpdir() }), { siteUrl: `http://127.0.0.1:${server.port}`, token: "t", log: () => {}, runCast: async (_a, o) => { o.onOutput("Error: deploy.sh failed\n"); return { code: 1, stderr: "" }; }, panes });
      await pollUntil(() => bodies.length > 0, "the daemon's exit report");
      expect(bodies[0]).toMatchObject({ deploy: "dp-15", exited: 1, output: "Error: deploy.sh failed\n" });
    } finally {
      server.stop(true);
    }
  });

  test("a host its pane could not run (exit 127) leaves the run to the daemon; one that ran and ended is left reported", async () => {
    const bodies: any[] = [];
    const server = Bun.serve({ port: 0, async fetch(req) { bodies.push(structuredClone(await req.json())); return new Response("{}"); } });
    try {
      for (const [code, deploy] of [[127, "dp-16"], [1, "dp-17"]] as const) {
        const ran: string[] = [];
        const lines: string[] = [];
        const panes: DeployPanes = { pane: () => null, start: async () => { fs.writeFileSync(deployLaunchLog(deploy), `env: cast: No such file or directory\n${RUNNER_EXIT_MARK} ${code} 0\n`); }, kill: () => {}, cast: ["cast"] };
        const r = await startLineDeploy(JSON.stringify({ deploy, root: os.tmpdir() }), { siteUrl: `http://127.0.0.1:${server.port}`, token: "t", log: (l) => lines.push(l), runCast: async () => { ran.push(deploy); return { code: 0, stderr: "" }; }, panes });
        if (code === 127) {
          await pollUntil(() => ran.length > 0, "the daemon's run of the deploy");
          expect(lines.join("\n")).toContain("exited 127 at once: env: cast: No such file or directory");
        } else {
          expect(r).toEqual({ accepted: deploy, pane: "wf-dp-17" });
          expect(ran).toEqual([]);
          expect(lines.join("\n")).toContain("its host exited 1 at once");
        }
      }
    } finally {
      server.stop(true);
    }
  });

  test("a checkout path with spaces stays one argument, never quoted into shell text", () => {
    const argv = deployPaneCommand(["/a b/bun", "/x/main.ts"], "dp-1", { CODECAST_CWD: "/Users/me/my repo", PATH: "/p" });
    expect(argv.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(argv.slice(3, 6)).toEqual(["codecast-run", deployLaunchLog("dp-1"), "/p"]);
    expect(argv.slice(6)).toEqual(["/usr/bin/env", "CODECAST_CWD=/Users/me/my repo", "PATH=/p", "/a b/bun", "/x/main.ts", "line", "deploy", "hosted", "dp-1"]);
  });
});
