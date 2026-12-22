// FIRST import: it moves this process onto a private tmux server before daemon.js
// snapshots the environment.
import "./test-helpers/isolatedTmuxServer.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hibernationConcurrencyForTests as h, sessionParkStateForTests, trackSessionPaneForTests } from "./daemon.js";
import { cleanupShimScript, writeShimScript } from "./test-helpers/fakeClaudeShim.js";
import { waitFor } from "./test-helpers/messagingHarness.js";
import { hasTmux, tmuxRun } from "./tmux.js";

// A forked session's id is not one `claude --resume` takes, so its resume runs a
// copy of the transcript under a new UUID. From then on the conversation, the
// hooks and the transcript all speak of that UUID, so the pane has to be
// recorded under it too.
//
// The transcript lives under a temp HOME of the test's own, never the real
// ~/.claude: a live daemon on the same machine syncs every transcript there
// into codecast as a real session, and messages sent to it can never deliver
// once the test removes its cwd.

const KEEPALIVE = `cc-forked-keepalive-${process.pid}`;
const TIMEOUT = 60_000;

describe.skipIf(!hasTmux())("the pane of a resumed forked session", () => {
  const forkedId = `forked-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const conversationId = `conv-${process.pid}`;
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forked-resume-")));
  const bin = path.join(cwd, "bin");
  const argsFile = path.join(cwd, "args");
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forked-resume-home-")));
  const realHome = process.env.HOME;
  const realPath = process.env.PATH;
  const projectDir = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  const shim = writeShimScript({ sessionId: crypto.randomUUID() });
  let ranAs = "";

  const launches = (): string[] => (fs.existsSync(argsFile) ? fs.readFileSync(argsFile, "utf-8").trim().split("\n") : []);

  beforeAll(() => {
    // The daemon roots its transcript lookups at process.env.HOME on each call.
    process.env.HOME = home;
    fs.mkdirSync(bin);
    // The daemon runs the claude it finds on its own PATH, by absolute path on
    // macOS, so the stand-in leads that PATH too: the installed claude never runs.
    process.env.PATH = `${bin}:${realPath}`;
    // bash runs through a link named claude, because ps names a script by its
    // own file on Linux and by its interpreter on macOS.
    const named = path.join(cwd, "named");
    fs.mkdirSync(named);
    fs.symlinkSync("/bin/bash", path.join(named, "claude"));
    fs.writeFileSync(path.join(bin, "claude"), `#!/bin/bash\necho "$*" >> '${argsFile}'\nexec '${named}/claude' '${shim}'\n`, { mode: 0o755 });
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, `${forkedId}.jsonl`), `${JSON.stringify({
      type: "user", uuid: crypto.randomUUID(), parentUuid: null, sessionId: forkedId, cwd,
      timestamp: new Date().toISOString(), message: { role: "user", content: "hello" },
    })}\n`);
    // The pane's shell must find the stand-in, whatever a login profile does to PATH.
    expect(tmuxRun(["new-session", "-d", "-s", KEEPALIVE]).status).toBe(0);
    tmuxRun(["set-option", "-g", "default-command", `PATH='${bin}':"$PATH" HOME='${home}' exec bash --norc --noprofile`]);
  });

  afterAll(() => {
    const pane = tmuxRun(["list-sessions", "-F", "#{session_name} #{@codecast_conversation_id}"]).stdout?.toString() ?? "";
    for (const line of pane.split("\n")) {
      const [name, conv] = line.split(" ");
      if (name && conv === conversationId) tmuxRun(["kill-session", "-t", name]);
    }
    tmuxRun(["set-option", "-gu", "default-command"]);
    tmuxRun(["kill-session", "-t", KEEPALIVE]);
    for (const id of [forkedId, ranAs]) if (id) trackSessionPaneForTests(id, null);
    cleanupShimScript(shim);
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    process.env.PATH = realPath;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  test("is recorded under the id claude runs, and a message that waited on the resume reaches it", async () => {
    const resume = (content: string) => h.autoResumeSession(forkedId, content, {}, cwd, conversationId, "claude", { userInitiated: true });
    const first = resume("");
    const second = resume("sent while it was resuming");
    expect(await Promise.all([first, second])).toEqual([true, true]);

    expect(launches()).toHaveLength(1);
    ranAs = launches()[0]!.match(/--resume ([0-9a-f-]{36})/)![1]!;
    expect(sessionParkStateForTests(ranAs).paneTracked).toBe(true);
    expect(sessionParkStateForTests(forkedId).paneTracked).toBe(false);

    const tagged = tmuxRun(["list-sessions", "-F", "#{@codecast_session_id}"]).stdout?.toString() ?? "";
    expect(tagged.split("\n")).toContain(ranAs);
    await waitFor(() => fs.readdirSync(projectDir).some((f) =>
      fs.readFileSync(path.join(projectDir, f), "utf-8").includes("sent while it was resuming")), { timeoutMs: 15_000, label: "the waiting message" });
  }, TIMEOUT);
});
