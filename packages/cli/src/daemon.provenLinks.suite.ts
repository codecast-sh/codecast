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
import { claudeProjectDirName } from "./projectPathResolver.js";

// What the daemon writes down when it starts a session's link, run for real: each kind of start goes through the daemon's own match (a Claude
// transcript turns up for a conversation the daemon started), and the cleanup then runs on the tombstone the server would list. Only one link is
// KNOWN: the id the daemon gave a Claude agent on its command line, with no transcript of it older than the start. A match by pane, folder,
// process or time proves nothing for any client (a session resumed or begun elsewhere cannot be told apart), so those files stay, and so do the
// files of an upgrade from an older daemon, a lost conversations.json and a damaged proven-links.json. The link itself is made as without the record.
setDefaultTimeout(60_000);
const dir = defaultConfigDir();
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-proven-"));
process.env.HOME = path.join(scratch, "home");
process.env.CODECAST_CODEX_HOME = path.join(scratch, "codex");
const H = 3_600_000;
const T0 = Date.now();
const ASSIGNED = randomUUID();
const CLAUDE_NEW = randomUUID();
const CLAUDE_USED = randomUUID();
const CLAUDE_BEGUN = randomUUID();
const CLAUDE_UNDATED = randomUUID();
const WEBS = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const CODEX_WEB = randomUUID();
const UPGRADE = randomUUID();
const LOST = randomUUID();
const DAMAGED = randomUUID();
const webPane = (i: number) => `cc-claude-proven${i}${WEBS[i].slice(0, 6)}`;
/** A pane the daemon opened `ago` ms ago: two hours by default, so the transcripts of the tests (an hour old) began after it. A folder match needs a pane opened minutes ago. */
const started = (projectPath: string, extra: object = {}, ago = 2 * H) => ({ tmuxSession: `cc-codex-${projectPath.slice(1)}`, projectPath, startedAt: Date.now() - ago, agentType: "codex", ...extra });
const claudeStart = (projectPath: string, extra: object = {}) => started(projectPath, { agentType: "claude", tmuxSession: `cc-claude-${projectPath.slice(1)}`, ...extra });
const hasTmux = Bun.which("tmux") !== null;
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "started-sessions.json"), JSON.stringify({
  "T-assigned": started("/assigned", { sessionId: ASSIGNED }),
  "T-claude-new": claudeStart("/cnew", { sessionId: CLAUDE_NEW }),
  "T-claude-used": claudeStart("/cused", { sessionId: CLAUDE_USED }),
  "T-claude-begun": claudeStart("/cbegun", { sessionId: CLAUDE_BEGUN }),
  "T-claude-undated": claudeStart("/cundated", { sessionId: CLAUDE_UNDATED }),
  "T-pane": started("/pane"),
  "T-pane-claude": claudeStart("/paneclaude"),
  "T-pane-pi": started("/panepi", { agentType: "pi" }),
  "T-folder": started("/folder", {}, 1000),
  "T-resumed": started("/resumed"),
  "T-registry-lost": started("/registrylost"),
  "T-fork": started("/fork"),
  ...Object.fromEntries(WEBS.map((id, i) => [`T-web-${i}`, { tmuxSession: webPane(i), projectPath: path.join(scratch, `web${i}`), startedAt: Date.now(), agentType: "claude", sessionId: id }])),
  "T-web-codex": { tmuxSession: "cc-codex-provenweb", projectPath: path.join(scratch, "webcodex"), startedAt: Date.now(), agentType: "codex", sessionId: CODEX_WEB },
  "T-upgrade": claudeStart("/upgrade", { sessionId: UPGRADE }),
  "T-lost": claudeStart("/lost", { sessionId: LOST }),
  "T-save": started("/save"),
  "T-damaged": claudeStart("/damaged", { sessionId: DAMAGED }),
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
/** A Claude transcript the way the agent wrote it, in the machine's Claude home: its first rows are dated `began`. */
function claudeTranscript(cwd: string, id: string, began = T0 - H, base = process.env.HOME!, opening: object[] = [{ type: "session-owner", sessionId: id }, { type: "api-request-route", sessionId: id }]) {
  const file = path.join(base, ".claude", "projects", claudeProjectDirName(cwd), `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = (at: number, type: string) => JSON.stringify({ type, uuid: `${id}-${type}`, sessionId: id, cwd, timestamp: new Date(at).toISOString(), message: { role: type === "user" ? "user" : "assistant", content: "hello" } });
  fs.writeFileSync(file, [...opening.map((r) => JSON.stringify(r)), row(began, "user"), row(began + 1000, "assistant")].join("\n") + "\n");
  const old = new Date(Date.now() - H);
  fs.utimesSync(file, old, old);
  return file;
}
/** The server lists the session as hard-deleted: one tombstone, and a cleanup run on this machine. */
async function purge(id: string, conversation: string, extra: object = {}) {
  const row = { session_id: id, conversation_id: conversation, deleted_at: Date.now() - 1_800_000, expired_at: Date.now() - 1_800_000, last_message_at: Date.now() - H, last_message_uuid: `${id}-assistant`, agent_type: "codex", ...extra };
  const deps = await realCleanupDeps({ psLines: async () => "", lsof: async () => ({ code: 1, stdout: "", stderr: "" }), client: async () => ({ token: "t", client: { query: async () => ({ deleted: [row], next: null }) } }) as any });
  const log: string[] = [];
  await runTemporaryCleanup({ ...deps, files: { ...deps.files, deletes: () => true }, log: (l) => log.push(l) });
  return log;
}
const holdsLink = (id: string, conversation: string) => { const m = JSON.parse(fs.readFileSync(path.join(dir, "conversations.json"), "utf-8")); return m[id] === conversation; };
/** The link the daemon makes after a match: conversations.json holds the id under the conversation (the session file pass writes it). */
function link(id: string, conversation: string) {
  const file = path.join(dir, "conversations.json");
  let held: Record<string, string> = {};
  try { held = JSON.parse(fs.readFileSync(file, "utf-8")); } catch { /* none yet */ }
  fs.writeFileSync(file, JSON.stringify({ ...held, [id]: conversation }));
}
/** A match writes its record through a dynamic import: let it run before the record is read. */
async function settle() {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
  flushProvenLinks();
}
const matched = async (client: "claude" | "codex" | "pi", id: string, cwd: string, file: string) => { const r = await d.matchStartedStub(client, id, cwd, file); await settle(); return r?.conversationId; };
const process_ = { pid: process.pid, tty: "/dev/pts/9", termProgram: "test" };

describe("the one start the daemon knows: an id it gave a Claude agent on its command line", () => {
  test("no transcript of it began before the start: written down, and the files go when the server purges the session", async () => {
    const file = claudeTranscript("/cnew", CLAUDE_NEW);
    expect(await matched("claude", CLAUDE_NEW, "/cnew", file)).toBe("T-claude-new");
    expect(provenLinkState(CLAUDE_NEW, "T-claude-new")).toBe("proven");
    expect(JSON.parse(fs.readFileSync(proven, "utf-8"))[CLAUDE_NEW].conversation).toBe("T-claude-new");
    link(CLAUDE_NEW, "T-claude-new");
    const log = await purge(CLAUDE_NEW, "T-claude-new", { agent_type: "claude" });
    expect(fs.existsSync(file), log.join("\n")).toBe(false);
    // The entry has done its work.
    flushProvenLinks();
    resetProvenLinks();
    expect(provenLinkState(CLAUDE_NEW, "T-claude-new")).toBe("none");
  });

  test("a transcript of the id older than the start (the agent refused it, the id was in use): linked as before, never written down, the files stay", async () => {
    const file = claudeTranscript("/cused", CLAUDE_USED, T0 - 100 * 24 * H);
    expect(await matched("claude", CLAUDE_USED, "/cused", file)).toBe("T-claude-used");
    expect(provenLinkState(CLAUDE_USED, "T-claude-used")).toBe("none");
    link(CLAUDE_USED, "T-claude-used");
    const log = await purge(CLAUDE_USED, "T-claude-used", { agent_type: "claude", last_message_at: T0 - 100 * 24 * H });
    expect(fs.existsSync(file), log.join("\n")).toBe(true);
  });

  test("a transcript that began just before the start, as the start is taken once the command is typed, still counts", async () => {
    const file = claudeTranscript("/cbegun", CLAUDE_BEGUN, T0 - 2 * H - 10_000);
    expect(await matched("claude", CLAUDE_BEGUN, "/cbegun", file)).toBe("T-claude-begun");
    expect(provenLinkState(CLAUDE_BEGUN, "T-claude-begun")).toBe("proven");
  });

  test("a transcript whose first row has no time, in front of rows of an older session: linked as before, never written down, the files stay", async () => {
    const older = { type: "user", sessionId: CLAUDE_UNDATED, message: { role: "user", content: "an older session's turn" } };
    const file = claudeTranscript("/cundated", CLAUDE_UNDATED, T0 - H, process.env.HOME!, [{ type: "session-owner" }, older]);
    expect(await matched("claude", CLAUDE_UNDATED, "/cundated", file)).toBe("T-claude-undated");
    expect(provenLinkState(CLAUDE_UNDATED, "T-claude-undated")).toBe("none");
    link(CLAUDE_UNDATED, "T-claude-undated");
    const log = await purge(CLAUDE_UNDATED, "T-claude-undated", { agent_type: "claude" });
    expect(fs.existsSync(file), log.join("\n")).toBe(true);
  });

  test("a Codex entry's id is not given on a command line, so it is no proof", async () => {
    const r = rollout("/assigned", ASSIGNED);
    const { cache } = await sync(r);
    expect(cache[ASSIGNED]).toBe("T-assigned");
    expect(provenLinkState(ASSIGNED, "T-assigned")).toBe("none");
    expect(fs.existsSync(proven)).toBe(false);
    await purge(ASSIGNED, "T-assigned");
    expect(fs.existsSync(r.file)).toBe(true);
  });
});

describe("a match by pane proves nothing, for each client: the files stay", () => {
  // A session begun in another terminal after the pane opened, then resumed in the pane while the daemon was off, has only rows newer than the pane.
  test("Claude: the transcript began after the pane opened, and the process is in the pane", async () => {
    const id = randomUUID();
    const file = claudeTranscript("/paneclaude", id);
    d.cacheSessionProcess(id, { ...process_, sessionId: id }, "cc-claude-paneclaude:0.0");
    expect(await matched("claude", id, "/paneclaude", file)).toBe("T-pane-claude");
    expect(provenLinkState(id, "T-pane-claude")).toBe("none");
    link(id, "T-pane-claude");
    const log = await purge(id, "T-pane-claude", { agent_type: "claude" });
    expect(fs.existsSync(file), log.join("\n")).toBe(true);
  });

  test("Codex: the same, through the daemon's own pass over the rollout", async () => {
    const r = rollout("/pane");
    d.cacheSessionProcess(r.id, { ...process_, sessionId: r.id }, "cc-codex-pane:0.0");
    const { cache } = await sync(r);
    expect(cache[r.id]).toBe("T-pane");
    expect(provenLinkState(r.id, "T-pane")).toBe("none");
    await purge(r.id, "T-pane");
    expect(fs.existsSync(r.file)).toBe(true);
  });

  test("another client (Pi, which any agent that writes a transcript delta takes)", async () => {
    const id = randomUUID();
    d.cacheSessionProcess(id, { ...process_, sessionId: id }, "cc-codex-panepi:0.0");
    expect(await matched("pi", id, "/panepi", claudeTranscript("/panepi", id))).toBe("T-pane-pi");
    expect(provenLinkState(id, "T-pane-pi")).toBe("none");
    expect(fs.existsSync(proven)).toBe(false);
  });

  test("an old session resumed in the pane: a 100 day old rollout of another session", async () => {
    const r = rollout("/resumed", randomUUID(), T0 - 100 * 24 * H);
    d.cacheSessionProcess(r.id, { ...process_, sessionId: r.id }, "cc-codex-resumed:0.0");
    const { cache } = await sync(r);
    expect(cache[r.id]).toBe("T-resumed");
    expect(provenLinkState(r.id, "T-resumed")).toBe("none");
    const log = await purge(r.id, "T-resumed", { last_message_at: T0 - 100 * 24 * H });
    expect(fs.existsSync(r.file), log.join("\n")).toBe(true);
  });

  test("the process cache lost what it knew about the process after a restart: the pane match is still no proof", async () => {
    const r = rollout("/registrylost");
    d.cacheSessionProcess(r.id, { ...process_, sessionId: r.id, termProgram: undefined }, "cc-codex-registrylost:0.0");
    const { cache } = await sync(r);
    expect(cache[r.id]).toBe("T-registry-lost");
    expect(provenLinkState(r.id, "T-registry-lost")).toBe("none");
    await purge(r.id, "T-registry-lost");
    expect(fs.existsSync(r.file)).toBe(true);
  });

  test("a Codex fork copies every row of the original with the fork's time, and is linked to the pane as before", async () => {
    const r = rollout("/fork");
    fs.writeFileSync(r.file, fs.readFileSync(r.file, "utf-8").replace('"source":"cli"', '"source":"cli","forked_from_id":"' + randomUUID() + '"'));
    d.cacheSessionProcess(r.id, { ...process_, sessionId: r.id }, "cc-codex-fork:0.0");
    const { cache } = await sync(r);
    expect(cache[r.id]).toBe("T-fork");
    expect(provenLinkState(r.id, "T-fork")).toBe("none");
    await purge(r.id, "T-fork");
    expect(fs.existsSync(r.file)).toBe(true);
  });
});

/** A web start in a real tmux pane that shows Claude's prompt, discovered the way the daemon does once the pane is ready. */
const CLAUDE_READY = ["  Claude Code v2.1.258", "", "────────────────", "❯      ", "────────────────", "  bypass permissions on (shift+tab to cycle)", ""];
async function webStart(i: number, conversation = `T-web-${i}`, pane = webPane(i), cwd = path.join(scratch, `web${i}`), frameLines = CLAUDE_READY) {
  fs.mkdirSync(cwd, { recursive: true });
  const frame = path.join(scratch, `frame${i}`);
  fs.writeFileSync(frame, frameLines.join("\n"));
  run("tmux", ["new-session", "-d", "-s", pane, "-x", "120", "-y", "30", `cat ${frame}; sleep 50`]);
  try {
    await d.discoverAndLinkSession(conversation, pane, cwd);
  } finally {
    try { run("tmux", ["kill-session", "-t", pane]); } catch { /* gone already */ }
  }
  return cwd;
}

describe.skipIf(!hasTmux)("a Claude start from the web", () => {
  test("the id the daemon assigned is written down when its pane is ready, with no transcript yet", async () => {
    await webStart(0);
    expect(holdsLink(WEBS[0], "T-web-0")).toBe(true);
    // The write is a dynamic import away from the link.
    await pollUntil(() => { flushProvenLinks(); return provenLinkState(WEBS[0], "T-web-0") === "proven"; }, "the assigned id written down");
  });

  test("a transcript of the id that is older than the start: linked as before, never written down", async () => {
    claudeTranscript(path.join(scratch, "web1"), WEBS[1], T0 - 100 * 24 * H);
    await webStart(1);
    expect(holdsLink(WEBS[1], "T-web-1")).toBe(true);
    await settle();
    expect(provenLinkState(WEBS[1], "T-web-1")).toBe("none");
  });

  test("a Codex entry's id was not given on a command line: linked when its pane is ready, never written down", async () => {
    await webStart(5, "T-web-codex", "cc-codex-provenweb", path.join(scratch, "webcodex"), ["╭────────────────────────────╮", "│ >_ OpenAI Codex (v0.153.4) │", "╰────────────────────────────╯", "", "› Ask Codex to do anything", " ", "  matrix default · /tmp/webcodex"]);
    expect(holdsLink(CODEX_WEB, "T-web-codex")).toBe(true);
    await settle();
    expect(provenLinkState(CODEX_WEB, "T-web-codex")).toBe("none");
  });

  // The same start three times: with no proven-links.json, with a damaged one and with one that cannot be written (a folder in its place).
  test("the link is the same whether the record is missing, damaged or cannot be written", async () => {
    for (const i of [2, 3, 4]) {
      fs.rmSync(proven, { force: true, recursive: true });
      if (i === 3) fs.writeFileSync(proven, "{ not json");
      if (i === 4) fs.mkdirSync(proven);
      resetProvenLinks();
      await webStart(i);
      expect(holdsLink(WEBS[i], `T-web-${i}`), `start ${i}`).toBe(true);
      await settle();
    }
  });
});

describe("an entry goes when the id is linked to another conversation", () => {
  test("a save of conversations.json that holds the id under another conversation drops its entry, and the ones still linked stay", async () => {
    const { recordProvenLink } = await import("./provenLinks.js");
    recordProvenLink("id-moved", "T-old", Date.now() - 5 * 60_000);
    recordProvenLink("id-kept", "T-keep", Date.now() - 5 * 60_000);
    // Any start saves conversations.json: this one's record already holds the two ids.
    const r = rollout("/save");
    await sync(r, undefined, { "id-moved": "T-other", "id-kept": "T-keep" });
    expect([provenLinkState("id-moved", "T-old"), provenLinkState("id-kept", "T-keep")]).toEqual(["none", "proven"]);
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
  /** A session proven for real (an assigned id, a new transcript), the way the first test does it. */
  async function proveClaude(conv: string, id: string, cwd: string) {
    const file = claudeTranscript(cwd, id);
    expect(await matched("claude", id, cwd, file)).toBe(conv);
    expect(provenLinkState(id, conv)).toBe("proven");
    link(id, conv);
    return file;
  }

  test("a link only conversations.json holds (a session from before this version) keeps its files, whatever that link was", async () => {
    const file = claudeTranscript("/upgrade", UPGRADE);
    link(UPGRADE, "T-upgrade");
    expect(holdsLink(UPGRADE, "T-upgrade")).toBe(true);
    await purge(UPGRADE, "T-upgrade", { agent_type: "claude" });
    expect(fs.existsSync(file)).toBe(true);
  });

  test("a conversations.json that was lost after the link keeps the files, though the link was proven", async () => {
    const file = await proveClaude("T-lost", LOST, "/lost");
    fs.writeFileSync(path.join(dir, "conversations.json"), "{ not json");
    await purge(LOST, "T-lost", { agent_type: "claude" });
    expect(fs.existsSync(file)).toBe(true);
    fs.rmSync(path.join(dir, "conversations.json"));
    await purge(LOST, "T-lost", { agent_type: "claude", deleted_at: Date.now() - 1_700_000 });
    expect(fs.existsSync(file)).toBe(true);
  });

  test("a damaged proven-links.json keeps the files, and says so in the log", async () => {
    const file = await proveClaude("T-damaged", DAMAGED, "/damaged");
    fs.writeFileSync(proven, "{ not json");
    resetProvenLinks();
    const log = await purge(DAMAGED, "T-damaged", { agent_type: "claude" });
    expect(fs.existsSync(file), log.join("\n")).toBe(true);
    expect(log.join("\n")).toContain("proven-links.json");
  });
});
