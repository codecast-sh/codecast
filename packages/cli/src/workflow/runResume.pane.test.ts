import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { findRunWindow, paneReplaceable, readRunnerExit, runnerLaunchLog, runPaneName, shortRunPaneName, startRunPane } from "./runResume.js";
import { pollUntil } from "../test-helpers/pollUntil.js";

describe("workflow/runResume startRunPane", () => {
  // A private tmux server whose default shell is `shell`, driven the way the daemon drives its own.
  const withServer = async (shell: string, body: (tmux: (...args: string[]) => string) => Promise<void>) => {
    const { execFileSync } = await import("child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runpane-"));
    const tmux = (...args: string[]) => execFileSync("tmux", ["-S", path.join(dir, "s"), "-f", "/dev/null", ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, SHELL: shell } });
    try { await body(tmux); } finally {
      try { tmux("kill-server"); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const gone = (tmux: (...args: string[]) => string, session: string) => () => { try { tmux("has-session", "-t", `=${session}`); return false; } catch { return true; } };
  let home: string;
  let prevDir: string | undefined;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "runpane-home-"));
    prevDir = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = home;
  });
  afterEach(() => {
    if (prevDir === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = prevDir;
    fs.rmSync(home, { recursive: true, force: true });
  });

  // oh-my-zsh asks "Would you like to update? [Y/n]" at startup. A launch line typed into that shell lost its
  // first character to the question and ran as `xec ...` (exit 127, pane gone, no trace).
  test("the runner runs whole on a machine whose shell reads a keystroke at startup", async () => {
    const rc = path.join(home, "asks.rc");
    fs.writeFileSync(rc, "read -r -n1 -p 'Would you like to update? [Y/n] ' answer; echo\n");
    const shell = path.join(home, "asking-shell");
    fs.writeFileSync(shell, `#!/bin/bash\nexec /bin/bash --noprofile --rcfile ${rc} -i "$@"\n`, { mode: 0o755 });
    const bin = path.join(home, "cast bin");
    fs.mkdirSync(bin);
    const out = path.join(home, "ran");
    const cast = path.join(bin, "fake cast");
    fs.writeFileSync(cast, `#!/bin/sh\nprintf '%s\\n' "$*" > '${out}'\n`, { mode: 0o755 });
    await withServer(shell, async (tmux) => {
      await startRunPane(async (args) => tmux(...args), { session: "wf-asks", cwd: home, cast: [cast], runId: "th_asks", path: process.env.PATH ?? "" });
      // Stop at the first of: the pane ends with its runner, or a shell in it reports the line it could not run.
      let screen = "";
      await pollUntil(() => {
        if (gone(tmux, "wf-asks")()) return true;
        try { screen = tmux("capture-pane", "-p", "-t", "=wf-asks:"); } catch { return true; }
        return /not found/.test(screen);
      }, "the run pane to end or its shell to fail the line", { ms: 10_000 });
      expect(fs.existsSync(out) ? fs.readFileSync(out, "utf-8") : `(the runner never ran; the pane shows: ${screen.trim()})`).toBe("workflow run-daemon th_asks\n");
    });
    expect(readRunnerExit("th_asks")).toMatchObject({ code: 0, stderr: [] });
  }, 30_000);

  // A pane whose runner exited used to sit at its shell, holding its own tmux
  // server forever (247 of them on 2026-10-23).
  test("the run's pane, and its tmux server, end when the runner exits", async () => {
    await withServer("/bin/bash", async (tmux) => {
      await startRunPane(async (args) => tmux(...args), { session: "wf-test", cwd: home, cast: ["true"], runId: "th_test", path: process.env.PATH ?? "" });
      await pollUntil(gone(tmux, "wf-test"), "the run pane to end with its runner", { ms: 10_000 });
      let serverUp = true;
      try { tmux("list-sessions"); } catch { serverUp = false; }
      expect(serverUp).toBe(false);
    });
  }, 30_000);

  test("a runner that cannot start leaves its exit code and stderr in the run's launch log", async () => {
    await withServer("/bin/bash", async (tmux) => {
      await startRunPane(async (args) => tmux(...args), { session: "wf-nope", cwd: home, cast: [path.join(home, "no such cast")], runId: "th_nope", path: process.env.PATH ?? "" });
      await pollUntil(gone(tmux, "wf-nope"), "the run pane to end", { ms: 10_000 });
    });
    expect(runnerLaunchLog("th_nope").startsWith(home)).toBe(true);
    const ended = readRunnerExit("th_nope");
    expect(ended?.code).toBe(127);
    expect(ended?.stderr.join("\n")).toContain("no such cast");
  }, 30_000);

  // Two runs made 41s apart shared the last six characters of their ids. The second one's start took the first
  // one's window for its own and reported success, and its run stayed pending.
  test("two runs whose ids end alike each get a window of their own", async () => {
    const [first, second] = ["th75ndg14w9ay45yz31rrg8x718mts61", "th720ktxvnafcxpr0646k8j9gs8mts61"];
    expect(shortRunPaneName(first)).toBe(shortRunPaneName(second));
    const cast = path.join(home, "cast");
    fs.writeFileSync(cast, "#!/bin/sh\nsleep 60\n", { mode: 0o755 });
    await withServer("/bin/bash", async (tmux) => {
      const find = (runId: string) => findRunWindow(runId, (args) => tmux(...args));
      const start = (runId: string, session: string) => startRunPane(async (args) => tmux(...args), { session, cwd: home, cast: [cast], runId, path: process.env.PATH ?? "" });
      expect(find(first)).toBeNull();

      // A run an older daemon started stands under the short name: its own run finds it, the other one does not.
      await start(first, shortRunPaneName(first));
      expect(find(first)).toMatchObject({ session: shortRunPaneName(first), own: true, pane: { runner: true } });
      expect(paneReplaceable(find(first)!.pane, Date.now() / 1000 + 3_600)).toBe(false);
      expect(find(second)).toBeNull();

      await start(second, runPaneName(second));
      expect(find(second)).toMatchObject({ session: runPaneName(second), own: true });
      expect(tmux("list-sessions", "-F", "#{session_name}").trim().split("\n").sort()).toEqual([runPaneName(second), shortRunPaneName(first)].sort());
    });
  }, 30_000);

  test("a window that holds the run's name for something else is a stranger's", async () => {
    await withServer("/bin/bash", async (tmux) => {
      tmux("new-session", "-d", "-s", runPaneName("th_mine"), "sleep 60");
      expect(findRunWindow("th_mine", (args) => tmux(...args))).toMatchObject({ session: "wf-th_mine", own: false });
    });
  }, 30_000);
});
