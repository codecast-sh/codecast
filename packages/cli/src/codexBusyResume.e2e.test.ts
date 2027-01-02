// FIRST import: it moves this process onto a private tmux server before daemon.js
// snapshots the environment.
import "./test-helpers/isolatedTmuxServer.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { codexSessionBusy } from "./codexSharedServer.js";
import { hibernationConcurrencyForTests as h, resumeOrRepair } from "./daemon.js";
import { generateCodexJsonl, writeCodexSession } from "./jsonlGenerator.js";
import { hasTmux, tmuxRun } from "./tmux.js";

// A Codex that answers a resume the way the real one did on 2026-12-29: the shared server had the session stuck
// closing, and only `--no-daemon` could open it.

const closing = (id: string) => `Error: Failed to resume session from /x/rollout-${id}.jsonl: thread/resume failed during TUI bootstrap: thread/resume failed: thread ${id} is closing; retry thread/resume after the thread is closed`;
const writer = (id: string) => `Error: Failed to resume session from /x/rollout-${id}.jsonl: thread ${id} already has an active writer`;

test("a busy session is told apart from a transcript Codex cannot open", () => {
  expect(codexSessionBusy(closing("01a2c38d-1bcf"))).toBe("closing");
  expect(codexSessionBusy(writer("01a2c38d-1bcf"))).toBe("writer");
  expect(codexSessionBusy("Error: Failed to resume session from /x/a.jsonl: invalid rollout")).toBeNull();
  expect(codexSessionBusy("› the terminal is closing; retry")).toBeNull();
});

describe.skipIf(!hasTmux())("resuming a Codex session its shared server will not open", () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-busy-home-")));
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-busy-")));
  const bin = path.join(home, "bin");
  const launches = path.join(home, "launches");
  const KEEPALIVE = `cx-busy-keepalive-${process.pid}`;
  const saved = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, PATH: process.env.PATH };

  beforeAll(() => {
    process.env.HOME = home;
    delete process.env.CODEX_HOME;
    process.env.PATH = `${bin}:${saved.PATH}`;
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(home, ".codex"));
    expect(tmuxRun(["new-session", "-d", "-s", KEEPALIVE]).status).toBe(0);
    tmuxRun(["set-option", "-g", "default-command", `HOME='${home}' PATH='${process.env.PATH}' exec bash --norc --noprofile`]);
  });

  afterAll(() => {
    for (const name of (tmuxRun(["list-sessions", "-F", "#{session_name}"]).stdout?.toString() ?? "").split("\n")) {
      if (name.startsWith("cx-resume-")) tmuxRun(["kill-session", "-t", name]);
    }
    tmuxRun(["set-option", "-gu", "default-command"]);
    tmuxRun(["kill-session", "-t", KEEPALIVE]);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  /** Installs the stand-in Codex and resumes a new session with it, as a delivery does. */
  const resumeWith = async (id: string, outsideServer: string) => {
    fs.writeFileSync(path.join(bin, "codex"), `#!/bin/bash\necho "$*" >> '${launches}'\ncase "$*" in *--no-daemon*) ${outsideServer} ;; esac\necho '${closing(id)}'\nexit 1\n`, { mode: 0o755 });
    fs.rmSync(launches, { force: true });
    const timestamp = "2026-12-29T00:00:00.000Z";
    const { jsonl } = generateCodexJsonl({
      conversation: { id: "conversation", title: "t", session_id: id, agent_type: "codex", project_path: cwd, model: "gpt-6-astra", message_count: 1, started_at: timestamp, updated_at: timestamp },
      messages: [{ role: "user", content: "earlier question", timestamp }],
    }, { sessionId: id, cwd });
    writeCodexSession(jsonl, id, undefined, path.join(home, ".codex"));
    let repairs = 0;
    const outcome = await resumeOrRepair(
      id,
      () => h.autoResumeSession(id, "", {}, cwd, `conv-${id}`, "codex", { userInitiated: true }),
      async () => { repairs++; return false; },
    );
    return { outcome, repairs, launches: fs.readFileSync(launches, "utf8").trim().split("\n") };
  };

  test("it is opened outside the server, with nothing rebuilt", async () => {
    const live = `printf '\\n› Ask Codex to do anything\\n\\n  ? for shortcuts\\n'; while sleep 1; do :; done`;
    const got = await resumeWith(crypto.randomUUID(), live);
    expect(got.launches.map((line) => line.includes("--no-daemon"))).toEqual([false, true]);
    expect(got).toMatchObject({ outcome: "resumed", repairs: 0 });
  }, 90_000);

  test("one still in use there too waits, with nothing rebuilt", async () => {
    const id = crypto.randomUUID();
    const got = await resumeWith(id, `echo '${writer(id)}'; exit 1`);
    expect(got.launches).toHaveLength(2);
    expect(got).toMatchObject({ outcome: "cancelled", repairs: 0 });
  }, 90_000);
});
