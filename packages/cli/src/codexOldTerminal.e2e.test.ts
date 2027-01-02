// FIRST import: it moves this process onto a private tmux server before daemon.js
// snapshots the environment.
import "./test-helpers/isolatedTmuxServer.js";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeOldCodexTerminals, codexSessionStartMs, stampRunTerminal } from "./codexOldTerminal.js";
import { hibernationConcurrencyForTests as h } from "./daemon.js";
import { generateCodexJsonl, writeCodexSession } from "./jsonlGenerator.js";
import { snapshotProcessTableAsync, type ProcRow } from "./processTable.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { hasTmux, tmuxRun, tmuxRunAsync } from "./tmux.js";
import { runningTriggerRuns } from "./triggerPane.js";
import { runTmuxSession } from "./triggerRunFiles.js";

/** A session id as Codex makes them: UUIDv7, its first 48 bits the time. */
const sessionAt = (ms: number) => {
  const time = Math.floor(ms).toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${crypto.randomUUID().slice(15)}`;
};

test("a session's start is read from its id", () => {
  expect(codexSessionStartMs(sessionAt(1798571013000))).toBe(1798571013000);
  expect(codexSessionStartMs("2f1c8a52-9f0e-4c59-8d0c-0d7a5b1c2e3f")).toBeNull();
});

test("a command that ends while the terminal is checked does not keep it open; one that still runs does", async () => {
  const row = (pid: number, ppid: number, command: string) => ({ pid, ppid, pgid: pid, startedAt: "Wed Dec 30 16:00:00 2026", command }) as ProcRow;
  const [shell, codex, ended, server] = [row(100, 1, "bash"), row(200, 100, "codex"), row(300, 200, "sleep 1"), row(400, 1, "vite")];
  const id = sessionAt(Date.now());
  const close = async (targets: ProcRow[], processes: ProcRow[]) => {
    const said: string[] = [];
    await closeOldCodexTerminals(id, "cx-resume-new", {
      tmux: async ([verb]) => ({ stdout: verb === "list-sessions" ? `ct-codex-1||${id}\n` : verb === "list-panes" ? `0|0|1|$1|%1|100||${id}\n` : verb === "if-shell" ? "closed\n" : "" }),
      runGoesOn: () => false, agentPid: async () => 200, processes: async () => processes,
      plan: async () => ({ targets, complete: true, roots: [100], sideSessions: [] }),
      busy: () => null, draft: async () => "", locked: (_, fn) => fn(), closed: async () => {}, log: (line) => { said.push(line); },
    });
    return said.join();
  };
  expect(await close([shell, codex, ended], [shell, codex])).toStartWith("Closed ct-codex-1:");
  expect(await close([shell, codex, server], [shell, codex, server])).toEndWith("something else runs in it");
});

describe.skipIf(!hasTmux())("resuming a Codex session whose trigger run left its terminal open", () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-old-home-")));
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-old-")));
  const bin = path.join(home, "bin");
  const KEEPALIVE = `cx-old-keepalive-${process.pid}`;
  const saved = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, PATH: process.env.PATH };
  const names = () => (tmuxRun(["list-sessions", "-F", "#{session_name}"]).stdout?.toString() ?? "").split("\n");
  const tmux = async (args: string[]) => ({ stdout: (await tmuxRunAsync(args)).stdout });
  const EMPTY = "› \\033[2mAsk Codex to do anything\\033[0m";

  beforeAll(() => {
    process.env.HOME = home;
    delete process.env.CODEX_HOME;
    process.env.PATH = `${bin}:${saved.PATH}`;
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(home, ".codex"));
    // Answers --help, which a resume asks first and waits 30 s for. Otherwise it shows what the first argument names, else
    // an empty input box, and waits in one long sleep: a new one every second can start between the two looks at the
    // processes, and then reads as something else running in the terminal.
    fs.writeFileSync(path.join(bin, "codex"), `#!/bin/bash\n[ "$1" = --help ] && exec echo --no-daemon\nscreen='${EMPTY}'\n[ -f "$1" ] && screen="$(cat "$1")"\nprintf "\\n$screen\\n\\n  ? for shortcuts\\n"\nwhile sleep 600; do :; done\n`, { mode: 0o755 });
    expect(tmuxRun(["new-session", "-d", "-s", KEEPALIVE]).status).toBe(0);
    tmuxRun(["set-option", "-g", "default-command", `HOME='${home}' PATH='${process.env.PATH}' exec bash --norc --noprofile`]);
  });

  afterEach(() => {
    runningTriggerRuns.clear();
    for (const name of names()) if (/^(cx-resume|ct-codex)-/.test(name)) tmuxRun(["kill-session", "-t", name]);
  });

  afterAll(() => {
    tmuxRun(["set-option", "-gu", "default-command"]);
    tmuxRun(["kill-session", "-t", KEEPALIVE]);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  /** A trigger run's terminal as the scheduler opens it, a launch script around Codex, showing `screen`. */
  const runTerminal = async (screen = EMPTY) => {
    const task = crypto.randomUUID().replaceAll("-", "");
    const terminal = runTmuxSession("codex", task);
    const [shown, script] = [path.join(home, `${task}.txt`), path.join(home, `${task}.sh`)];
    fs.writeFileSync(shown, screen);
    fs.writeFileSync(script, `codex '${shown}'\n:\n`);
    expect(tmuxRun(["new-session", "-d", "-s", terminal, "-c", cwd]).status).toBe(0);
    tmuxRun(["send-keys", "-t", terminal, `bash '${script}'`, "Enter"]);
    await pollUntil(() => tmuxRun(["capture-pane", "-p", "-t", terminal]).stdout?.toString().includes("? for shortcuts"), "the run's Codex to show");
    return { task, terminal };
  };

  const resume = async (id: string) => {
    const timestamp = "2026-12-29T00:00:00.000Z";
    const { jsonl } = generateCodexJsonl({
      conversation: { id: "conversation", title: "t", session_id: id, agent_type: "codex", project_path: cwd, model: "gpt-6-astra", message_count: 1, started_at: timestamp, updated_at: timestamp },
      messages: [{ role: "user", content: "earlier question", timestamp }],
    }, { sessionId: id, cwd });
    writeCodexSession(jsonl, id, undefined, path.join(home, ".codex"));
    expect(await h.autoResumeSession(id, "", {}, cwd, `conv-${id}`, "codex", { userInitiated: true })).toBe(true);
    const open = names();
    expect(open.filter((name) => name.startsWith("cx-resume-"))).toHaveLength(1);
    return open;
  };

  test("the idle one closes, and only the resumed one is left", async () => {
    const { task, terminal } = await runTerminal();
    const id = sessionAt(Date.now());
    await stampRunTerminal(task, id, tmux);
    expect(await resume(id)).not.toContain(terminal);
  }, 90_000);

  test("one at work, one with unsent text and one whose run goes on stay", async () => {
    for (const [screen, goesOn] of [[`• Working (19s • esc to interrupt)\\n\\n${EMPTY}`, false], ["› half a thought", false], [EMPTY, true]] as const) {
      const { task, terminal } = await runTerminal(screen);
      if (goesOn) runningTriggerRuns.add(terminal);
      const id = sessionAt(Date.now());
      await stampRunTerminal(task, id, tmux);
      expect(await resume(id)).toContain(terminal);
      for (const name of names()) if (name.startsWith("cx-resume-")) tmuxRun(["kill-session", "-t", name]);
    }
  }, 180_000);

  test("one somebody has open stays", async () => {
    const { task, terminal } = await runTerminal();
    const id = sessionAt(Date.now());
    await stampRunTerminal(task, id, tmux);
    const viewer = `cx-old-viewer-${process.pid}`;
    tmuxRun(["new-session", "-d", "-s", viewer, `env -u TMUX tmux -S "$(tmux display-message -p '#{socket_path}')" attach -t ${terminal}`]);
    try {
      await pollUntil(() => tmuxRun(["display-message", "-p", "-t", terminal, "#{session_attached}"]).stdout?.toString().trim() === "1", "the viewer to attach");
      expect(await resume(id)).toContain(terminal);
    } finally {
      tmuxRun(["kill-session", "-t", viewer]);
    }
  }, 90_000);

  test("an earlier run's session is not taken for the one in a terminal opened since", async () => {
    const { task, terminal } = await runTerminal();
    const id = sessionAt(Date.now() - 3600_000);
    await stampRunTerminal(task, id, tmux);
    expect(await resume(id)).toContain(terminal);
  }, 90_000);

  // Whatever happens between the last look and the closing: only the pane that was checked may go.
  test("a terminal that changed while it was checked stays, and so does one that took its name", async () => {
    const open = (terminal: string) => tmuxRun(["new-session", "-d", "-s", terminal, "-c", cwd]);
    const meanwhile: Record<string, [(terminal: string, id: string) => void, boolean]> = {
      nothing: [() => {}, true],
      "another one took the name": [(terminal) => { tmuxRun(["kill-session", "-t", terminal]); open(terminal); }, false],
      "another one took the name, for the same session": [(terminal, id) => { tmuxRun(["kill-session", "-t", terminal]); open(terminal); tmuxRun(["set-option", "-t", terminal, "@codecast_run_session_id", id]); }, false],
      "somebody added a window": [(terminal) => { tmuxRun(["new-window", "-d", "-t", terminal]); }, false],
      "somebody split the pane": [(terminal) => { tmuxRun(["split-window", "-d", "-t", terminal]); }, false],
      "its run goes on after all": [(terminal) => { runningTriggerRuns.add(terminal); }, false],
    };
    for (const [what, [change, closes]] of Object.entries(meanwhile)) {
      const { task, terminal } = await runTerminal();
      const id = sessionAt(Date.now());
      await stampRunTerminal(task, id, tmux);
      const reaped: string[] = [];
      const said: string[] = [];
      await closeOldCodexTerminals(id, "cx-resume-new", {
        tmux, runGoesOn: (t) => runningTriggerRuns.has(t), agentPid: async (pid) => pid, processes: () => snapshotProcessTableAsync(),
        plan: async () => ({ targets: [], complete: true, roots: [], sideSessions: [] }), busy: () => null,
        draft: async (t) => { change(t, id); return ""; },
        locked: (_t, fn) => fn(), closed: async (t) => { reaped.push(t); }, log: (line) => { said.push(line); },
      });
      expect({ what, open: names().includes(terminal), reaped, lines: said.length }).toEqual({ what, open: !closes, reaped: closes ? [terminal] : [], lines: 1 });
    }
  }, 180_000);
});
