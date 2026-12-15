import { describe, expect, test } from "bun:test";
import { parseProcessTable } from "./processTable.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { tmuxSocketDir } from "./tmuxRoute.js";
import { ownServerEnding, refusedTmuxServerIsLive, sessionServerPlan, startTmuxGuarded, startTmuxGuardedSync, startsTmuxServer, TmuxServerBusyError, tmuxNoStartFailure } from "./tmux.js";

const REFUSED = "error connecting to /private/tmp/tmux-501/default (Connection refused)\n";
const ABSENT = "error connecting to /private/tmp/tmux-501/default (No such file or directory)\n";

// Records each argv and fails the `-N` attempt with `stderr`, the way execFile does.
function fakeTmux(stderr: string) {
  const calls: string[][] = [];
  const run = (args: string[]) => {
    calls.push(args);
    if (args[0] === "-N") throw Object.assign(new Error("Command failed"), { stderr });
    return "started";
  };
  return { calls, run };
}

describe("starting a tmux session never replaces a live server", () => {
  test("only the commands that can start a server are guarded", () => {
    expect(startsTmuxServer(["new-session", "-d", "-s", "x"])).toBe(true);
    expect(startsTmuxServer(["start-server"])).toBe(true);
    expect(startsTmuxServer(["has-session", "-t", "x"])).toBe(false);
    expect(startsTmuxServer(["send-keys", "-t", "x", "new-session"])).toBe(false);
  });

  test("a failed -N attempt is read off tmux's own words", () => {
    expect(tmuxNoStartFailure(ABSENT)).toBe("absent");
    expect(tmuxNoStartFailure("no server running on /tmp/tmux-501/default")).toBe("absent");
    expect(tmuxNoStartFailure(REFUSED)).toBe("refused");
    expect(tmuxNoStartFailure("tmux: unknown option -- N\nusage: tmux [-2CDlNuvV]")).toBe("unsupported");
    expect(tmuxNoStartFailure("duplicate session: x")).toBe("other");
  });

  test("a reachable server takes the session on the -N attempt alone", () => {
    const calls: string[][] = [];
    expect(startTmuxGuardedSync(["new-session", "-d"], (args) => { calls.push(args); return "ok"; })).toBe("ok");
    expect(calls).toEqual([["-N", "new-session", "-d"]]);
  });

  // The 2026-10-06 shape: the socket refuses, the server behind it is alive.
  test("a refusing socket whose server is alive is never started over", async () => {
    const sync = fakeTmux(REFUSED);
    expect(() => startTmuxGuardedSync(["new-session", "-d"], sync.run, () => true)).toThrow(TmuxServerBusyError);
    expect(sync.calls).toEqual([["-N", "new-session", "-d"]]);
    const later = fakeTmux(REFUSED);
    await expect(startTmuxGuarded(["new-session", "-d"], async (a) => later.run(a), async () => true)).rejects.toThrow(TmuxServerBusyError);
    expect(later.calls).toEqual([["-N", "new-session", "-d"]]);
  });

  test("a refusing socket left by a dead server, or no socket at all, starts one", async () => {
    for (const [stderr, live] of [[REFUSED, false], [ABSENT, true]] as const) {
      const sync = fakeTmux(stderr);
      expect(startTmuxGuardedSync(["new-session", "-d"], sync.run, () => live)).toBe("started");
      expect(sync.calls).toEqual([["-N", "new-session", "-d"], ["new-session", "-d"]]);
      const later = fakeTmux(stderr);
      expect(await startTmuxGuarded(["new-session", "-d"], async (a) => later.run(a), async () => live)).toBe("started");
    }
  });

  test("a failure of the command itself is not retried", () => {
    const tmux = fakeTmux("duplicate session: x");
    expect(() => startTmuxGuardedSync(["new-session", "-d"], tmux.run, () => false)).toThrow("Command failed");
    expect(tmux.calls).toHaveLength(1);
  });

  test("liveness comes from the process table, and a failed ps is no proof of absence", () => {
    const uid = process.getuid?.() ?? 501;
    const withServer = parseProcessTable(` 1897     1   ${uid} tmux new-session -d -s cc-resume-a\n`);
    const privateOnly = parseProcessTable(` 1613     1   ${uid} tmux -S /tmp/x/default start-server\n`);
    expect(refusedTmuxServerIsLive(withServer, {})).toBe(true);
    expect(refusedTmuxServerIsLive(privateOnly, {})).toBe(false);
    expect(refusedTmuxServerIsLive([], {})).toBe(true);
    // A private socket cannot be matched to a process, so it keeps the plain start.
    expect(refusedTmuxServerIsLive(withServer, { TMUX_TMPDIR: "/tmp/private" })).toBe(false);
  });
});

describe("a session's own server starts on the PATH every other tmux call uses", () => {
  test("from launchd's PATH (the daemon's), the job names tmux by its full path and runs with the tool dirs", () => {
    const plan = sessionServerPlan("ct-claude-pathcheck", ["new-session", "-d", "-s", "ct-claude-pathcheck"], { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env.HOME });
    expect(plan.argv[0]).toMatch(/\/tmux$/);
    expect(plan.argv[0].startsWith("/")).toBe(true);
    expect(plan.env.PATH!.split(":")).toContain("/opt/homebrew/bin");
    expect(plan.env.PATH!.startsWith("/usr/bin:/bin:/usr/sbin:/sbin")).toBe(true);
  });
});

describe("a kill that ends a session's own server", () => {
  const setup = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "own-server-end-"));
    const env = { TMUX_TMPDIR: dir };
    const socket = path.join(tmuxSocketDir(env), "cast-ct-claude-abc123");
    fs.mkdirSync(path.dirname(socket), { recursive: true });
    fs.writeFileSync(socket, "");
    // The server bound its socket well before the kill. Linux stamps files from
    // a coarse clock, so a socket made a moment ago could share a successor's mtime.
    const bound = new Date(Date.now() - 60_000);
    fs.utimesSync(socket, bound, bound);
    return { env, socket, argv: ["-L", "cast-ct-claude-abc123", "kill-session", "-t", "ct-claude-abc123"] };
  };

  test("waits for the server to exit, then removes the socket it left", () => {
    const { env, socket, argv } = setup();
    let alive = true;
    const ending = ownServerEnding(argv, env, () => "4242 1\n", { alive: () => alive });
    expect(ending).not.toBeNull();
    expect(ending!.pending()).toBe(true);
    alive = false;
    expect(ending!.pending()).toBe(false);
    ending!.settle();
    expect(fs.existsSync(socket)).toBe(false);
  });

  // A start of the same name in the gap binds a new socket; removing it would
  // strand the new server's agent.
  test("leaves a socket another server bound after the kill", () => {
    const { env, socket, argv } = setup();
    let alive = true;
    const ending = ownServerEnding(argv, env, () => "4242 1", { alive: () => alive })!;
    fs.rmSync(socket);
    fs.writeFileSync(socket, "new server");
    alive = false;
    ending.settle();
    expect(fs.readFileSync(socket, "utf-8")).toBe("new server");
  });

  test("stops waiting at its limit and keeps the socket of a server still running", () => {
    const { env, socket, argv } = setup();
    let t = 0;
    const ending = ownServerEnding(argv, env, () => "4242 1", { alive: () => true, now: () => t })!;
    expect(ending.pending()).toBe(true);
    t = 3_001;
    expect(ending.pending()).toBe(false);
    ending.settle();
    expect(fs.existsSync(socket)).toBe(true);
  });

  test("runs the kill as before when other sessions stay, the pid cannot be read, or the call ends nothing", () => {
    const { env, argv } = setup();
    expect(ownServerEnding(argv, env, () => "4242 2")).toBeNull();
    expect(ownServerEnding(argv, env, () => "")).toBeNull();
    expect(ownServerEnding(argv, env, () => { throw new Error("can't find session"); })).toBeNull();
    expect(ownServerEnding(["-L", "cast-ct-claude-abc123", "kill-server"], env, () => "4242 2")).not.toBeNull();
    expect(ownServerEnding(["kill-session", "-t", "ct-claude-abc123"], env, () => "4242 1")).toBeNull();
    expect(ownServerEnding(["-L", "cast-ct-claude-abc123", "send-keys", "-t", "x"], env, () => "4242 1")).toBeNull();
  });
});
