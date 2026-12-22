import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import "./test-helpers/noFileWriter.js";
import { execFileSync as run } from "./proc.js";
import { defaultConfigDir } from "./config/configDir.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { strictStub } from "./test-helpers/strictStub.js";

// What the daemon writes down when it starts a session's link, run for real: each kind of start goes through the daemon's own match (a Codex
// transcript turns up for a conversation the daemon started), and the cleanup then runs on the tombstone the server would list. Only a link the
// daemon KNOWS gets its files deleted: the id it assigned, or the agent in the pane it opened. A folder match, an upgrade from an older daemon's
// files, a lost conversations.json and a damaged proven-links.json all keep the files, and the link itself is made exactly as without the record.
// The agent in the daemon's pane counts only when its transcript began after the pane did: an old session resumed there is linked as before and
// its files stay.
setDefaultTimeout(60_000);
const dir = defaultConfigDir();
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-proven-"));
process.env.HOME = path.join(scratch, "home");
process.env.CODECAST_CODEX_HOME = path.join(scratch, "codex");
const H = 3_600_000;
const T0 = Date.now();
const ASSIGNED = randomUUID();
const COMPARED = [randomUUID(), randomUUID(), randomUUID()];
/** A pane the daemon opened `ago` ms ago: two hours by default, so the transcripts of the tests (an hour old) began after it. A folder match needs a pane opened minutes ago. */
const started = (projectPath: string, extra: object = {}, ago = 2 * H) => ({ tmuxSession: `cc-codex-${projectPath.slice(1)}`, projectPath, startedAt: Date.now() - ago, agentType: "codex", ...extra });
const WEB = randomUUID();
const WEB_PANE = `cc-claude-proven${WEB.slice(0, 6)}`;
const hasTmux = Bun.which("tmux") !== null;
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "started-sessions.json"), JSON.stringify({
  "T-assigned": started("/assigned", { sessionId: ASSIGNED }),
  "T-pane": started("/pane"),
  "T-folder": started("/folder", {}, 1000),
  "T-resumed": started("/resumed"),
  "T-web": { tmuxSession: WEB_PANE, projectPath: path.join(scratch, "web"), startedAt: Date.now(), agentType: "claude", sessionId: WEB },
  "T-process-by-folder": started("/byfolder"),
  "T-upgrade": started("/upgrade"),
  "T-lost": started("/lost"),
  "T-save": started("/save"),
  "T-damaged": started("/damaged"),
  ...Object.fromEntries(COMPARED.map((id, i) => [`T-cmp-${i}`, started(`/cmp${i}`, { sessionId: id })])),
}));
const d = await import("./daemon.js");
const { provenLinkState, flushProvenLinks, resetProvenLinks } = await import("./provenLinks.js");
const { runTemporaryCleanup, realCleanupDeps } = await import("./temporaryCleanup.js");
const { applyServerTombstones, forgetTombstoneCache } = await import("./temporaryTombstones.js");
const proven = path.join(dir, "proven-links.json");
afterAll(() => { d.setActiveConfigForTests(null); fs.rmSync(scratch, { recursive: true, force: true }); });
beforeAll(() => d.setActiveConfigForTests({ sync_mode: "all" } as any));
beforeEach(() => { resetProvenLinks(); fs.rmSync(proven, { force: true, recursive: true }); forgetTombstoneCache(); fs.rmSync(path.join(dir, "temporary-tombstones.json"), { force: true }); });
const queue = strictStub<any>("RetryQueue", { getPendingOperations: () => [], hasPendingConversation: () => false, add: () => "queued" });

function server(answer = "conv-minted") {
  const calls: unknown[][] = [];
  const s = new Proxy({} as any, { get: (_t, m) => (typeof m === "symbol" || m === "then" ? undefined : async (...a: any[]) => { calls.push([m, m === "addMessages" ? a[0].conversationId : a[0]?.sessionId ?? a[0]]); return m === "createConversation" ? answer : undefined; }) });
  return { calls, s };
}
/** A Codex rollout the way the agent wrote it an hour ago, in the machine's Codex home. */
function rollout(cwd: string, id = randomUUID(), began = T0 - H) {
  const file = path.join(process.env.CODECAST_CODEX_HOME!, "sessions", "2026", "12", "21", `rollout-2026-12-21T10-00-00-${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const at = new Date(began).toISOString();
  fs.writeFileSync(file, [{ type: "session_meta", timestamp: at, payload: { id, cwd, source: "cli" } }, { type: "response_item", timestamp: at, payload: { type: "message", id: "m1", role: "user", content: [{ type: "input_text", text: "hello" }] } }].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const old = new Date(Date.now() - H);
  fs.utimesSync(file, old, old);
  return { id, file };
}
async function sync(r: { id: string; file: string }, answer?: string, cache: Record<string, string> = {}) {
  const w = server(answer);
  await d.processCodexSession(r.file, r.id, w.s, "user", undefined, cache, queue, {}, {}, () => {});
  flushProvenLinks();
  const old = new Date(Date.now() - H);
  fs.utimesSync(r.file, old, old);
  return { cache, calls: w.calls };
}
/** The server lists the session as hard-deleted: one tombstone, and a cleanup run on this machine. */
async function purge(id: string, conversation: string, extra: object = {}) {
  const row = { session_id: id, conversation_id: conversation, deleted_at: Date.now() - 1_800_000, expired_at: Date.now() - 1_800_000, last_message_at: Date.now() - H, agent_type: "codex", ...extra };
  const deps = await realCleanupDeps({ psLines: async () => "", lsof: async () => ({ code: 1, stdout: "", stderr: "" }), client: async () => ({ token: "t", client: { query: async () => ({ deleted: [row], next: null }) } }) as any });
  const log: string[] = [];
  await runTemporaryCleanup({ ...deps, log: (l) => log.push(l) });
  return log;
}
const holdsLink = (id: string, conversation: string) => { const m = JSON.parse(fs.readFileSync(path.join(dir, "conversations.json"), "utf-8")); return m[id] === conversation; };

describe("the starts the daemon knows", () => {
  test("the id it assigned: linked, written down, and the files go when the server purges the session", async () => {
    const r = rollout("/assigned", ASSIGNED);
    const { cache } = await sync(r);
    expect(cache[ASSIGNED]).toBe("T-assigned");
    expect(provenLinkState(ASSIGNED, "T-assigned")).toBe("proven");
    expect(JSON.parse(fs.readFileSync(proven, "utf-8"))[ASSIGNED].conversation).toBe("T-assigned");
    const log = await purge(ASSIGNED, "T-assigned");
    expect(fs.existsSync(r.file), log.join("\n")).toBe(false);
    // The entry has done its work.
    flushProvenLinks();
    resetProvenLinks();
    expect(provenLinkState(ASSIGNED, "T-assigned")).toBe("none");
  });

  test("the agent in the pane it opened: linked, written down, and the files go", async () => {
    const r = rollout("/pane");
    d.cacheSessionProcess(r.id, { pid: process.pid, tty: "/dev/pts/9", sessionId: r.id, termProgram: "test" }, "cc-codex-pane:0.0");
    const { cache } = await sync(r);
    expect(cache[r.id]).toBe("T-pane");
    expect(provenLinkState(r.id, "T-pane")).toBe("proven");
    await purge(r.id, "T-pane");
    expect(fs.existsSync(r.file)).toBe(false);
  });
});

describe("an old session resumed in the daemon's pane", () => {
  test("is linked as before and never written down: a 100 day old rollout of another session keeps its files", async () => {
    const r = rollout("/resumed", randomUUID(), T0 - 100 * 24 * H);
    d.cacheSessionProcess(r.id, { pid: process.pid, tty: "/dev/pts/9", sessionId: r.id, termProgram: "test" }, "cc-codex-resumed:0.0");
    const { cache } = await sync(r);
    expect(cache[r.id]).toBe("T-resumed");
    expect(provenLinkState(r.id, "T-resumed")).toBe("none");
    const log = await purge(r.id, "T-resumed", { last_message_at: T0 - 100 * 24 * H });
    expect(fs.existsSync(r.file), log.join("\n")).toBe(true);
  });
});

describe.skipIf(!hasTmux)("a Claude start from the web", () => {
  test("the id the daemon assigned is written down when its pane is ready, with no transcript yet", async () => {
    const cwd = path.join(scratch, "web");
    fs.mkdirSync(cwd, { recursive: true });
    const frame = path.join(scratch, "frame");
    fs.writeFileSync(frame, ["  Claude Code v2.1.258", "", "────────────────", "❯      ", "────────────────", "  bypass permissions on (shift+tab to cycle)", ""].join("\n"));
    run("tmux", ["new-session", "-d", "-s", WEB_PANE, "-x", "120", "-y", "30", `cat ${frame}; sleep 50`]);
    try {
      await d.discoverAndLinkSession("T-web", WEB_PANE, cwd);
    } finally {
      try { run("tmux", ["kill-session", "-t", WEB_PANE]); } catch { /* gone already */ }
    }
    expect(holdsLink(WEB, "T-web")).toBe(true);
    // The write is a dynamic import away from the link.
    await pollUntil(() => { flushProvenLinks(); return provenLinkState(WEB, "T-web") === "proven"; }, "the assigned id written down");
  });
});

describe("the mark of a process found by its folder and start time", () => {
  const id = randomUUID();
  const info = { pid: process.pid, tty: "/dev/pts/9", sessionId: id, termProgram: "test" };

  test("stays with the cached process when a later fill for the same pid does not know it, and goes with the pid", async () => {
    d.cacheSessionProcess(id, { ...info, byFolder: true }, "cc-codex-x:0.0");
    expect((await d.getCachedSessionProcess(id))?.byFolder).toBe(true);
    d.cacheSessionProcess(id, info, "cc-codex-x:0.0");
    expect((await d.getCachedSessionProcess(id))?.byFolder).toBe(true);
    d.cacheSessionProcess(id, { ...info, pid: process.pid + 1 }, "cc-codex-x:0.0");
    expect((await d.getCachedSessionProcess(id))?.byFolder).toBeUndefined();
  });
});

describe("an entry goes when the id is linked to another conversation", () => {
  test("a save of conversations.json that holds the id under another conversation drops its entry, and the ones still linked stay", async () => {
    const { recordProvenLink } = await import("./provenLinks.js");
    recordProvenLink("id-moved", "T-old", Date.now() - 5 * 60_000);
    recordProvenLink("id-kept", "T-keep", Date.now() - 5 * 60_000);
    // Any start saves conversations.json: this one's record already holds the two ids.
    const r = rollout("/save");
    d.cacheSessionProcess(r.id, { pid: process.pid, tty: "/dev/pts/9", sessionId: r.id, termProgram: "test" }, "cc-codex-save:0.0");
    await sync(r, undefined, { "id-moved": "T-other", "id-kept": "T-keep" });
    expect([provenLinkState("id-moved", "T-old"), provenLinkState("id-kept", "T-keep"), provenLinkState(r.id, "T-save")]).toEqual(["none", "proven", "proven"]);
  });
});

describe("the starts it only guesses", () => {
  test("a folder match is linked as before, and never written down: the files stay", async () => {
    const r = rollout("/folder");
    const { cache } = await sync(r);
    expect(cache[r.id]).toBe("T-folder");
    expect(provenLinkState(r.id, "T-folder")).toBe("none");
    expect(fs.existsSync(proven)).toBe(false);
    const log = await purge(r.id, "T-folder");
    expect(fs.existsSync(r.file)).toBe(true);
    expect(log.join("\n")).toContain("never saw the id assigned");
  });

  test("a process found by its folder and start time, in a pane of the daemon's, is no proof either", async () => {
    const r = rollout("/byfolder");
    d.cacheSessionProcess(r.id, { pid: process.pid, tty: "/dev/pts/9", sessionId: r.id, termProgram: "test", byFolder: true }, "cc-codex-byfolder:0.0");
    const { cache } = await sync(r);
    expect(cache[r.id]).toBe("T-process-by-folder");
    expect(provenLinkState(r.id, "T-process-by-folder")).toBe("none");
    await purge(r.id, "T-process-by-folder");
    expect(fs.existsSync(r.file)).toBe(true);
  });

  test("a conversation the server already held for the id is stored as before, and is no proof", async () => {
    const r = rollout("/nowhere");
    const { cache } = await sync(r, "conv-the-server-had");
    expect(cache[r.id]).toBe("conv-the-server-had");
    expect(provenLinkState(r.id, "conv-the-server-had")).toBe("none");
    await purge(r.id, "conv-the-server-had");
    expect(fs.existsSync(r.file)).toBe(true);
  });
});

describe("what an older daemon or a damaged record leaves", () => {
  test("a link only conversations.json holds (a session from before this version) keeps its files, whatever that link was", async () => {
    const r = rollout("/upgrade");
    d.cacheSessionProcess(r.id, { pid: process.pid, tty: "/dev/pts/9", sessionId: r.id, termProgram: "test" }, "cc-codex-upgrade:0.0");
    await sync(r);
    fs.rmSync(proven, { force: true });
    resetProvenLinks();
    expect(holdsLink(r.id, "T-upgrade")).toBe(true);
    await purge(r.id, "T-upgrade");
    expect(fs.existsSync(r.file)).toBe(true);
  });

  test("a conversations.json that was lost after the link keeps the files, though the link was proven", async () => {
    const r = rollout("/lost", randomUUID());
    d.cacheSessionProcess(r.id, { pid: process.pid, tty: "/dev/pts/9", sessionId: r.id, termProgram: "test" }, "cc-codex-lost:0.0");
    await sync(r);
    expect(provenLinkState(r.id, "T-lost")).toBe("proven");
    fs.writeFileSync(path.join(dir, "conversations.json"), "{ not json");
    await purge(r.id, "T-lost");
    expect(fs.existsSync(r.file)).toBe(true);
    fs.rmSync(path.join(dir, "conversations.json"));
    await purge(r.id, "T-lost", { deleted_at: Date.now() - 1_700_000 });
    expect(fs.existsSync(r.file)).toBe(true);
  });

  test("a damaged proven-links.json keeps the files, and says so in the log", async () => {
    const r = rollout("/damaged");
    d.cacheSessionProcess(r.id, { pid: process.pid, tty: "/dev/pts/9", sessionId: r.id, termProgram: "test" }, "cc-codex-damaged:0.0");
    await sync(r);
    fs.writeFileSync(proven, "{ not json");
    resetProvenLinks();
    const log = await purge(r.id, "T-damaged");
    expect(fs.existsSync(r.file), log.join("\n")).toBe(true);
    expect(log.join("\n")).toContain("proven-links.json");
  });
});

describe("syncing is as without the record", () => {
  // The same kind of start three times: with no proven-links.json, with a damaged one and with one that cannot be written (a folder in its place).
  test("a start links with the same server calls and the same entry whether the record is missing, damaged or cannot be written", async () => {
    const seen: { cache: unknown; calls: unknown }[] = [];
    for (const [i, id] of COMPARED.entries()) {
      fs.rmSync(proven, { force: true, recursive: true });
      if (i === 1) fs.writeFileSync(proven, "{ not json");
      if (i === 2) fs.mkdirSync(proven);
      resetProvenLinks();
      const { cache, calls } = await sync(rollout(`/cmp${i}`, id));
      const norm = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll(id, "ID").replaceAll(`T-cmp-${i}`, "CONV"));
      seen.push({ cache: norm(cache), calls: norm(calls) });
      expect(Object.values(cache)).toEqual([`T-cmp-${i}`]);
    }
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
    expect((seen[0].calls as unknown[][]).some((c) => c[0] === "createConversation")).toBe(false);
  });
});
