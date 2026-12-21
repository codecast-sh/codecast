import "./test-helpers/isolatedTmuxServer.js";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { paneCommand } from "./workflow/runResume.js";
import { readPaneExit, RUNNER_EXIT_MARK } from "./tmuxRoute.js";
import { spawnSync } from "./proc.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { tmuxRun, tmuxRunAsync } from "./tmux.js";
import { sessionServerSockets, tmuxSocketDir, withTmuxSession } from "./tmuxRoute.js";

// Real tmux servers on this process's private TMUX_TMPDIR (the preload), each
// agent session on its own, started as a launchd job on macOS.
const run = Math.random().toString(36).slice(2, 8);
const own = `cc-claude-e2e${run}`;
const second = `cx-resume-e2e${run}`;
const shared = `cast-term-e2e${run}`;
const orphaned = `wf-e2e${run}`;
// Generous timeouts: these run beside a busy fleet.
const on = { env: { CODECAST_TMUX_PER_SESSION: "1" }, timeout: 60_000 };
const slow = { timeout: 60_000 };
// Well under the 20s a start that never sees its session waits before it gives up.
const SERVER_START_WAIT_MS = 10_000;
const socketPath = (session: string) => path.join(tmuxSocketDir(), `cast-${session}`);
// A raw client must be handed the environment: without one it does not see the
// private TMUX_TMPDIR the preload set, and reaches the machine's real server.
const rawTmux = (args: string[]) => spawnSync("tmux", args, { stdio: "ignore", env: process.env }).status;

setDefaultTimeout(180_000);

afterAll(() => {
  // By process: the preload may already have removed the private socket directory.
  for (const s of [own, second, orphaned]) spawnSync("pkill", ["-f", `tmux -L cast-${s} `], { stdio: "ignore" });
  tmuxRun(["kill-session", "-t", shared]);
});

describe("one tmux server per agent session", () => {
  test("an agent session's new-session starts a server of its own", async () => {
    const r = await tmuxRunAsync(["new-session", "-d", "-s", own, "-x", "80", "-y", "20"], on);
    expect(r.status).toBe(0);
    expect(fs.existsSync(socketPath(own))).toBe(true);
    expect(sessionServerSockets()).toContain(`cast-${own}`);
    // The shared server does not hold it.
    expect(rawTmux(["has-session", "-t", `=${own}`])).not.toBe(0);
    expect(rawTmux(["-L", `cast-${own}`, "has-session", "-t", `=${own}`])).toBe(0);
  });

  test("the launchd job that started it is gone, and the server outlived it", () => {
    if (process.platform !== "darwin") return;
    const label = `sh.codecast.tmux.${own}`;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && spawnSync("/bin/launchctl", ["print", `gui/${process.getuid!()}/${label}`], { stdio: "ignore" }).status === 0) Bun.sleepSync(200);
    expect(spawnSync("/bin/launchctl", ["print", `gui/${process.getuid!()}/${label}`], { stdio: "ignore" }).status).not.toBe(0);
    expect(tmuxRun(["has-session", "-t", own]).status).toBe(0);
  });

  // The job's label must not reach the panes, or every process in them reads
  // itself as that launchd job (interactiveJob.ts skips its cap and escape).
  test("the server's environment carries no launchd job label", () => {
    if (process.platform !== "darwin") return;
    const r = tmuxRun(["show-environment", "-g", "-t", own, "CAST_LAUNCHD_LABEL"]);
    expect(r.stdout).not.toContain("sh.codecast.tmux.");
  });

  test("calls naming the session reach its server", () => {
    expect(tmuxRun(["send-keys", "-t", own, "-l", "echo routed-ok"]).status).toBe(0);
    expect(tmuxRun(["send-keys", "-t", own, "Enter"]).status).toBe(0);
    const deadline = Date.now() + 10_000;
    let screen = "";
    while (Date.now() < deadline && !/^routed-ok$/m.test(screen)) {
      screen = tmuxRun(["capture-pane", "-p", "-t", `${own}:0.0`]).stdout;
      Bun.sleepSync(100);
    }
    expect(screen).toMatch(/^routed-ok$/m);
    expect(path.basename(tmuxRun(["display-message", "-p", "-t", own, "#{socket_path}"]).stdout.trim())).toBe(`cast-${own}`);
  });

  test("a fleet listing names sessions on every server", async () => {
    expect(tmuxRun(["new-session", "-d", "-s", shared], { ...on, env: {} }).status).toBe(0);
    expect((await tmuxRunAsync(["new-session", "-d", "-s", second], on)).status).toBe(0);
    for (const list of [tmuxRun(["list-sessions", "-F", "#{session_name}"], slow), await tmuxRunAsync(["list-sessions", "-F", "#{session_name}"], slow)]) {
      const names = list.stdout.trim().split("\n");
      expect(list.status).toBe(0);
      expect(names).toEqual(expect.arrayContaining([own, second, shared]));
    }
  });

  test("in a session's scope a pane id reaches that session's pane, though every server has a %0", async () => {
    const ids = await withTmuxSession(second, () => tmuxRunAsync(["list-panes", "-a", "-F", "#{pane_id}|#{session_name}"]));
    expect(ids.stdout.trim().split("\n").every((l) => l.endsWith(`|${second}`))).toBe(true);
    const pane = ids.stdout.trim().split("|")[0];
    const named = await withTmuxSession(second, () => tmuxRunAsync(["display-message", "-p", "-t", pane, "#{session_name}"]));
    expect(named.stdout.trim()).toBe(second);
  });

  test("a socket no server listens on is dropped from listings, not fatal to them", () => {
    const stale = `cc-claude-stale${run}`;
    const sock = socketPath(stale);
    const srv = spawnSync("python3", ["-I", "-c", `import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.close()`, sock]);
    expect(srv.status).toBe(0);
    expect(fs.existsSync(sock)).toBe(true);
    const list = tmuxRun(["list-sessions", "-F", "#{session_name}"], slow);
    expect(list.status).toBe(0);
    expect(list.stdout).toContain(own);
    expect(fs.existsSync(sock)).toBe(false);
  });

  // tmux leaves a socket behind when its server exits; the next listing that
  // finds no server process on it removes it.
  test("killing the session ends its server, and the next listing drops its socket", () => {
    expect(tmuxRun(["kill-session", "-t", second], slow).status).toBe(0);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && spawnSync("pgrep", ["-f", `-L cast-${second} `]).status === 0) Bun.sleepSync(200);
    const list = tmuxRun(["list-sessions", "-F", "#{session_name}"], slow);
    expect(list.status).toBe(0);
    expect(list.stdout).not.toContain(second);
    expect(sessionServerSockets()).not.toContain(`cast-${second}`);
  });

  // 2026-12-15: a scheduled run reuses its pane name and kills the last run's
  // session right before its new-session, which reached the exiting server
  // ("server exited unexpectedly", "duplicate session", "can't find pane").
  test("a kill that ends a session's server returns once the server is gone, so the same name starts again at once", async () => {
    const reused = `ct-claude-reuse${run}`;
    const serverPid = () => Number((spawnSync("pgrep", ["-f", `tmux -L cast-${reused} `], { encoding: "utf-8" }).stdout ?? "").trim().split("\n")[0]);
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (const kill of [() => tmuxRun(["kill-session", "-t", reused], slow), () => tmuxRunAsync(["kill-session", "-t", reused], slow)]) {
      expect((await tmuxRunAsync(["new-session", "-d", "-s", reused, "-x", "80", "-y", "20"], on)).status).toBe(0);
      const pid = serverPid();
      expect(pid).toBeGreaterThan(1);
      expect((await kill()).status).toBe(0);
      expect(alive(pid)).toBe(false);
      expect(fs.existsSync(socketPath(reused))).toBe(false);
    }
    for (let i = 0; i < 5; i++) {
      expect((await tmuxRunAsync(["new-session", "-d", "-s", reused, "-x", "80", "-y", "20"], on)).status).toBe(0);
      expect((await tmuxRunAsync(["send-keys", "-t", reused, "-l", "true"], slow)).status).toBe(0);
      expect((await tmuxRunAsync(["kill-session", "-t", reused], slow)).status).toBe(0);
    }
  });

  test("with the switch off an agent session stays on the shared server", () => {
    const plain = `cc-claude-plain${run}`;
    expect(tmuxRun(["new-session", "-d", "-s", plain], { env: { CODECAST_TMUX_PER_SESSION: "0" }, timeout: 60_000 }).status).toBe(0);
    expect(fs.existsSync(socketPath(plain))).toBe(false);
    expect(rawTmux(["has-session", "-t", `=${plain}`])).toBe(0);
    tmuxRun(["kill-session", "-t", plain]);
  });

  // 2026-10-17: runner panes whose servers had lost their socket files. Each
  // resume started another server beside the orphan, and then every attempt
  // after failed busy, so four runs could not get a runner back.
  test("a server whose socket file is gone is reclaimed, not started over", async () => {
    expect((await tmuxRunAsync(["new-session", "-d", "-s", orphaned, "-x", "80", "-y", "20"], on)).status).toBe(0);
    const servers = () => (spawnSync("pgrep", ["-f", `tmux -L cast-${orphaned} `], { encoding: "utf-8" }).stdout ?? "").trim().split("\n").filter(Boolean);
    const [first] = servers();
    fs.rmSync(socketPath(orphaned));
    await tmuxRunAsync(["new-session", "-d", "-s", orphaned, "-x", "80", "-y", "20"], on);
    expect(servers()).toEqual([first]);
    expect(rawTmux(["-L", `cast-${orphaned}`, "has-session", "-t", `=${orphaned}`])).toBe(0);
  });

  // A runner whose pane command exits within the first poll ends its session and server before has-session sees
  // them: the start used to wait out its 20s and throw "did not start", hiding the cause the launch log held.
  test("a pane whose command ends at once counts as started, and its launch log says why", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pane-exit-"));
    try {
      for (const [i, argv, code] of [[1, ["/bin/sh", "-c", "echo boom >&2; exit 3"], 3], [2, ["/no/such/cast"], 127]] as const) {
        const log = path.join(dir, `${i}.log`);
        fs.writeFileSync(log, `${RUNNER_EXIT_MARK} 0 1\n`);
        const session = `wf-e2e-exit${i}${run}`;
        const t0 = Date.now();
        const cmd = ["new-session", "-d", "-s", session, ...paneCommand([...argv], { log, path: process.env.PATH ?? "" })];
        const r = i === 1 ? await tmuxRunAsync(cmd, on) : tmuxRun(cmd, on);
        expect(r.status).toBe(0);
        expect(Date.now() - t0).toBeLessThan(SERVER_START_WAIT_MS);
        // new-session can return before the wrapper writes the exit line (Linux CI, run 50108887739); the seeded
        // `0` line is cleared by the wrapper's awk on start, so wait for this command's code.
        await pollUntil(() => readPaneExit(log)?.code === code, `pane ${i}'s exit line`).catch(() => {});
        expect(readPaneExit(log)?.code).toBe(code);
        if (i === 1) expect(readPaneExit(log)?.stderr).toEqual(["boom"]);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
