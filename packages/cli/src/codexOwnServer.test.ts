import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ownServerArgs, ownServerResumeArgs, sessionLocked } from "./codexOwnServer.js";

// A binary name per test: the answer is kept per binary.
const has = async () => "      --no-daemon\n          Run without the shared background server";
const lacks = async () => "Usage: codex [OPTIONS] [PROMPT]";

test("a Codex terminal codecast opens stays off the shared server", async () => {
  expect(await ownServerArgs("codex", ["--yolo"], "codex-has", has)).toEqual(["--no-daemon"]);
});

test("a Codex too old for the flag, and every other agent, launches as before", async () => {
  expect(await ownServerArgs("codex", [], "codex-old", lacks)).toEqual([]);
  expect(await ownServerArgs("claude", [], "claude", has)).toEqual([]);
});

test("a launch that already chose its server keeps its choice", async () => {
  for (const args of [["--no-daemon"], ["--remote", "ws://x"], ["--remote=ws://x"]]) {
    expect(await ownServerArgs("codex", args, "codex-chosen", has)).toEqual([]);
  }
});

test("a probe that fails is asked again, and the flag is passed meanwhile", async () => {
  expect(await ownServerArgs("codex", [], "codex-slow", async () => { throw new Error("timed out"); })).toEqual(["--no-daemon"]);
  expect(await ownServerArgs("codex", [], "codex-slow", lacks)).toEqual([]);
});

test("reopening a session waits for the shared server to let go of it", async () => {
  let asked = 0;
  const got = await ownServerResumeArgs("codex", [], "codex-wait", "01a2d049", () => {}, { help: has, pollMs: 1, locked: async () => ++asked < 4 });
  expect({ got, asked }).toEqual({ got: ["--no-daemon"], asked: 4 });
});

test("a session still held after the wait is reopened through the shared server", async () => {
  const lines: string[] = [];
  expect(await ownServerResumeArgs("codex", [], "codex-held", "01a2d049", (line) => lines.push(line), { help: has, pollMs: 1, waitMs: 5, locked: async () => true })).toEqual([]);
  expect(lines).toHaveLength(1);
});

test("a prompt that names the flag has not chosen a server", async () => {
  expect(await ownServerArgs("codex", ["--search", "--", "--no-daemon"], "codex-prompt", has)).toEqual(["--no-daemon"]);
});

test("a leftover lock on a machine without lsof is unknown, and the session opens on its own at once", async () => {
  const saved = { CODEX_HOME: process.env.CODEX_HOME, PATH: process.env.PATH };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-lock-"));
  try {
    fs.mkdirSync(path.join(home, "thread-writer-locks"));
    fs.writeFileSync(path.join(home, "thread-writer-locks", "01a2d049.lock"), "");
    process.env.CODEX_HOME = home;
    expect(await sessionLocked("01a2d049")).toBe(false);
    expect(await sessionLocked("no-such-session")).toBe(false);
    process.env.PATH = home;
    expect(await sessionLocked("01a2d049")).toBe("unknown");
    const lines: string[] = [];
    expect(await ownServerResumeArgs("codex", [], "codex-no-lsof", "01a2d049", (line) => lines.push(line), { help: has })).toEqual(["--no-daemon"]);
    expect(lines).toEqual([]);
  } finally {
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : (process.env[key] = value);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
