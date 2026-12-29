import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { loadScaledMs } from "./test-helpers/machineLoad.js";
import { registerOpencodeStore } from "./opencodeStorage.js";
import { probeForExec } from "./workers/operations.js";
import { PS_ARGS, PS_OPTIONS, deletingIsOn, realCleanupDeps, runAgentCommand } from "./temporaryCleanup.js";
import { HELD_UUID, heldText } from "./test-helpers/heldTranscript.js";

// The pieces of the real dependencies that the cleanup's other tests replace: the agent command and the PATH it runs on, the call to the
// server, the OpenCode stores and the shape of the `ps` call. Nothing here runs a real agent, `ps` or `lsof`.
const isolated = isolateCodecastDir("temporary-real-deps-");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-real-deps-"));
const savedPath = process.env.PATH;
const savedHome = process.env.HOME;
const LIMIT = loadScaledMs(15_000);
const configFile = path.join(isolated.dir, "config.json");
const switchDeleting = (value: unknown) => fs.writeFileSync(configFile, JSON.stringify({ temporary_files_delete: value }));
beforeAll(() => {
  process.env.HOME = path.join(scratch, "home");
  switchDeleting(true); // these tests are about a machine that deletes; what the switch does has its own tests below
});
afterEach(() => { process.env.PATH = savedPath; });
afterAll(() => {
  process.env.PATH = savedPath;
  process.env.HOME = savedHome;
  isolated.restore();
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** A stand-in `opencode` in `~/.opencode/bin` (where OpenCode's installer puts it): records its arguments and the PATH it got, and exits with `code`. */
function installOpencode(code: number): string {
  const dir = path.join(process.env.HOME!, ".opencode", "bin");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "opencode"), `#!/bin/sh\necho "$@" > "$(dirname "$0")/args"\necho "$PATH" > "$(dirname "$0")/path"\nexit ${code}\n`, { mode: 0o755 });
  return dir;
}

describe("the agent command is found the way the daemon finds it under launchd or the systemd unit", () => {
  test("a bare PATH still finds opencode in ~/.opencode/bin, and the child's PATH carries that folder", async () => {
    const dir = installOpencode(0);
    process.env.PATH = "/usr/bin:/bin";
    expect(await runAgentCommand("opencode", ["session", "delete", "ses_abc"])).toEqual({ code: 0, output: "" });
    expect(fs.readFileSync(path.join(dir, "args"), "utf8").trim()).toBe("session delete ses_abc");
    expect(fs.readFileSync(path.join(dir, "path"), "utf8")).toContain(dir);
  }, LIMIT);

  test("the real dependencies run it the same way", async () => {
    installOpencode(0);
    process.env.PATH = "/usr/bin:/bin";
    const deps = await realCleanupDeps({ psLines: async () => "", lsof: async () => ({ code: 1, stdout: "", stderr: "" }) });
    expect(await deps.files.runAgent?.("opencode", ["session", "delete", "ses_abc"])).toEqual({ code: 0, output: "" });
  }, LIMIT);

  test("a non-zero exit is its code, and a command that is not there is ENOENT", async () => {
    installOpencode(3);
    process.env.PATH = "/usr/bin:/bin";
    expect(await runAgentCommand("opencode", ["session", "delete", "ses_abc"])).toEqual({ code: 3, output: "" });
    fs.rmSync(path.join(process.env.HOME!, ".opencode"), { recursive: true });
    // The search is given, so no `opencode` installed on the machine running the tests (agentSpawnPath adds /usr/local/bin and /opt/homebrew/bin) can be found and run.
    const empty = path.join(scratch, "empty-path");
    fs.mkdirSync(empty, { recursive: true });
    await expect(runAgentCommand("opencode", ["session", "delete", "ses_abc"], 30_000, empty)).rejects.toMatchObject({ code: "ENOENT" });
  }, LIMIT);
});

describe("the call to the server", () => {
  const rows = { expired: [], deleted: [], next: null };

  test("a client with no token never asks: an empty answer would read as a complete list and drop every saved entry", async () => {
    const asked: unknown[] = [];
    const deps = await realCleanupDeps({ client: async () => ({ token: "", client: { query: async (...args) => (asked.push(args), rows) } }) });
    expect(await deps.signedIn()).toBe(false);
    await expect(deps.fetchPage(null)).rejects.toThrow("not signed in");
    expect(asked).toEqual([]);
  });

  test("with a token the page is asked for with it, the page size and the cursor", async () => {
    const asked: unknown[][] = [];
    const deps = await realCleanupDeps({ client: async () => ({ token: "tok", client: { query: async (...args) => (asked.push(args), rows) } }) });
    expect(await deps.signedIn()).toBe(true);
    expect(await deps.fetchPage('{"source":"deleted","cursor":"c"}')).toBe(rows);
    expect(asked).toEqual([["sessionDelete:temporaryTombstones", { api_token: "tok", limit: 100, cursor: '{"source":"deleted","cursor":"c"}' }]]);
  });
});

describe("the OpenCode stores", () => {
  test("a profile's store carries its profile name, so the delete leaves it alone", async () => {
    registerOpencodeStore(path.join(scratch, "profile-store.db"), "work");
    const deps = await realCleanupDeps({ psLines: async () => "", lsof: async () => ({ code: 1, stdout: "", stderr: "" }) });
    const stores = deps.files.opencodeStores?.() ?? [];
    expect(stores[0]).toEqual({ path: path.join(process.env.HOME!, ".local", "share", "opencode", "opencode.db"), profile: null });
    expect(stores).toContainEqual({ path: path.join(scratch, "profile-store.db"), profile: "work" });
  });
});

describe("the Codex profile homes", () => {
  test("the real dependencies search the saved profiles' folder in the codecast dir, and the machine home as before", async () => {
    const deps = await realCleanupDeps({ psLines: async () => "", lsof: async () => ({ code: 1, stdout: "", stderr: "" }) });
    expect(deps.files.codexProfilesDir?.()).toBe(path.join(isolated.dir, "codex-accounts"));
    const id = "11111111-2222-4333-8444-555555555555";
    const copy = path.join(isolated.dir, "codex-accounts", "work", "sessions", `rollout-2026-12-21T10-00-00-${id}.jsonl`);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, heldText(copy, Date.now() - 3 * 3_600_000));
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(copy, old, old);
    // The proof is the machine's own record of which conversation each session id synced into, read from the codecast dir.
    fs.writeFileSync(path.join(isolated.dir, "conversations.json"), JSON.stringify({ [id]: "conv-purged" }));
    // And the link must be one the machine knows (proven-links.json).
    const { recordProvenLink, flushProvenLinks, resetProvenLinks } = await import("./provenLinks.js");
    resetProvenLinks();
    recordProvenLink(id, "conv-purged");
    flushProvenLinks();
    const { createRemover } = await import("./temporaryLocalFiles.js");
    const out = await createRemover({ ...deps.files, claudeConfigDirs: () => [], codexHome: () => path.join(scratch, "no-codex") }).remove(id, { conversation_id: "conv-purged", last_message_uuid: HELD_UUID, expired_at: Date.now() - 1_800_000, last_message_at: Date.now() - 3_600_000 });
    expect(out).toEqual([expect.objectContaining({ agent: "codex", action: "deleted", target: copy })]);
  });
});

describe("the switch for deleting", () => {
  afterEach(() => { fs.rmSync(configFile, { recursive: true, force: true }); switchDeleting(true); });

  test.each<[string, () => void]>([
    ["no config.json", () => fs.rmSync(configFile)],
    ["a config.json without the key", () => fs.writeFileSync(configFile, "{}")],
    ["one that is not JSON", () => fs.writeFileSync(configFile, '{"temporary_files_delete": true')],
    ["one that is a list", () => fs.writeFileSync(configFile, "[true]")],
    ["one that cannot be read as a file", () => { fs.rmSync(configFile); fs.mkdirSync(configFile); }],
    ["false", () => switchDeleting(false)],
    ["the word true", () => switchDeleting("true")],
    ["the number 1", () => switchDeleting(1)],
  ])("%s is off", async (_name, write) => {
    write();
    expect(deletingIsOn()).toBe(false);
    const deps = await realCleanupDeps({ psLines: async () => "", lsof: async () => ({ code: 1, stdout: "", stderr: "" }) });
    expect(deps.files.deletes?.()).toBe(false);
  });

  test("it is read again on every ask, so a change needs no restart", async () => {
    const deps = await realCleanupDeps({ psLines: async () => "", lsof: async () => ({ code: 1, stdout: "", stderr: "" }) });
    expect(deps.files.deletes?.()).toBe(true);
    switchDeleting(false);
    expect(deps.files.deletes?.()).toBe(false);
    switchDeleting(true);
    expect(deps.files.deletes?.()).toBe(true);
  });
});

describe("the ps call", () => {
  test("is a shape the worker protocol carries, so it runs off the loop and does not use up the one-time env warning", () => {
    expect(probeForExec("ps", PS_ARGS, PS_OPTIONS)).not.toBeNull();
  });
});

describe.skipIf(process.getuid?.() === 0)("a Claude config dir that cannot be read", () => {
  test("counts as a session that may be running, and the lookup says the dirs are unreadable", async () => {
    const home = process.env.HOME!;
    const locked = path.join(home, ".cc-locked");
    fs.mkdirSync(locked, { recursive: true });
    fs.writeFileSync(path.join(locked, ".claude.json"), "{}");
    fs.chmodSync(locked, 0o000);
    try {
      const deps = await realCleanupDeps({ psLines: async () => "", lsof: async () => ({ code: 1, stdout: "", stderr: "" }) });
      expect(deps.files.claudeDirsUnreadable?.()).toBe(true);
      expect(await deps.files.isRunning("12345678-1234-4234-8234-123456789012")).toBe(true);
    } finally {
      fs.chmodSync(locked, 0o700);
      fs.rmSync(locked, { recursive: true, force: true });
    }
    const deps = await realCleanupDeps({ psLines: async () => "", lsof: async () => ({ code: 1, stdout: "", stderr: "" }) });
    expect(deps.files.claudeDirsUnreadable?.()).toBe(false);
    expect(await deps.files.isRunning("12345678-1234-4234-8234-123456789012")).toBe(false);
  }, LIMIT);
});

describe("a Claude run by another user (root, sudo, a shared HOME)", () => {
  const id = "22222222-3333-4444-8555-666666666666";
  /** The registration Claude writes for pid `pid`, the signal `process.kill(pid, 0)` meets as `code`, and the session's file with the link this machine proved. */
  async function removeWith(pid: number, code: "EPERM" | "ESRCH") {
    const dir = path.join(process.env.HOME!, ".claude");
    const file = path.join(dir, "projects", "p", `${id}.jsonl`);
    fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(path.join(dir, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: id, procStart: "123" }));
    fs.writeFileSync(file, heldText(file, Date.now() - 3 * 3_600_000));
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(file, old, old);
    fs.writeFileSync(path.join(isolated.dir, "conversations.json"), JSON.stringify({ [id]: "conv-purged" }));
    const { recordProvenLink, flushProvenLinks, resetProvenLinks } = await import("./provenLinks.js");
    resetProvenLinks();
    recordProvenLink(id, "conv-purged");
    flushProvenLinks();
    const realKill = process.kill;
    // No process is signalled: the call for this pid answers as the system does for a process of another user, or for none.
    process.kill = ((p: number, sig?: string | number) => {
      if (p !== pid) return realKill.call(process, p, sig as number);
      throw Object.assign(new Error(code), { code });
    }) as typeof process.kill;
    try {
      const deps = await realCleanupDeps({ psLines: async () => "", lsof: async () => ({ code: 1, stdout: "", stderr: "" }) });
      const { createRemover } = await import("./temporaryLocalFiles.js");
      const out = await createRemover({ ...deps.files, codexHome: () => path.join(scratch, "no-codex") }).remove(id, { conversation_id: "conv-purged", last_message_uuid: HELD_UUID, expired_at: Date.now() - 1_800_000, last_message_at: Date.now() - 3_600_000 });
      return { out, file, exists: fs.existsSync(file) };
    } finally {
      process.kill = realKill;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a process the daemon may not signal (EPERM) is a running session: the cleanup keeps the file", async () => {
    const { out, exists } = await removeWith(424242, "EPERM");
    expect(exists).toBe(true);
    expect(out.every((o) => o.action !== "deleted")).toBe(true);
  }, LIMIT);

  test("the same registration of a process that is gone (ESRCH) does not hold it: the file goes", async () => {
    const { out, exists } = await removeWith(424243, "ESRCH");
    expect(out).toContainEqual(expect.objectContaining({ agent: "claude", action: "deleted" }));
    expect(exists).toBe(false);
  }, LIMIT);
});
