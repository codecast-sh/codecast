import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { codecastPath } from "./codecastDir.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { loadScaledMs } from "./test-helpers/machineLoad.js";
import { RECENT_WRITE_MS } from "./temporaryLocalFiles.js";
import { READ_EVERY_MS, appendCleanupLog, maintainTemporaryCleanup, realCleanupDeps, resetFailureLog, resetReadSchedule, runTemporaryCleanup, type CleanupDeps } from "./temporaryCleanup.js";
import { BUSY_RETRY_MS, BUSY_SLOW_RETRY_MS, NOT_FOUND_TRIES, applyServerTombstones, deletedEntry, forgetTombstoneCache, isDeletedTombstone, markHandled, unhandledDeleted } from "./temporaryTombstones.js";
import { HELD_UUID, heldText } from "./test-helpers/heldTranscript.js";

const isolated = isolateCodecastDir("temporary-cleanup-");
/** The time limit of a test that runs 25 or 30 sessions: it follows the machine's load, as the other slow tests of this feature do. */
const LIMIT = loadScaledMs(15_000);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-cleanup-agents-"));
afterAll(() => {
  isolated.restore();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const EXPIRED = "aaaaaaaa-0000-4000-8000-000000000001";
const EARLIER = "aaaaaaaa-0000-4000-8000-000000000002";
const DELETED = "bbbbbbbb-0000-4000-8000-000000000001";
/** The conversation the server purged, and the one the machine's own record links every id to unless a test says otherwise. */
const CONV = "conv-purged";
const OLD = new Date(Date.now() - 2 * RECENT_WRITE_MS);

/** Expired after every file here was written (they are 20 minutes old), as a tombstone the server recorded says. */
const EXPIRED_AFTER = Date.now() - RECENT_WRITE_MS;

let n = 0;
let claude: string;
let codex: string;
let clock: number;
beforeEach(() => {
  clock = Date.now();
  resetFailureLog();
  fs.rmSync(codecastPath("temporary-tombstones.json"), { force: true });
  forgetTombstoneCache();
  const root = path.join(scratch, `w${n++}`);
  claude = path.join(root, ".claude");
  codex = path.join(root, ".codex");
  fs.mkdirSync(path.join(claude, "projects", "proj"), { recursive: true });
  fs.mkdirSync(path.join(codex, "sessions", "2026", "12", "21"), { recursive: true });
});

const transcript = (id: string) => put(path.join(claude, "projects", "proj", `${id}.jsonl`));
const rollout = (id: string) => put(path.join(codex, "sessions", "2026", "12", "21", `rollout-2026-12-21T10-00-00-${id}.jsonl`));
function put(file: string): string {
  fs.writeFileSync(file, heldText(file, OLD));
  fs.utimesSync(file, OLD, OLD);
  return file;
}

type Page = Awaited<ReturnType<CleanupDeps["fetchPage"]>>;

/** The server's list the way it arrives: expired ids first, then the deleted ones in two pages of their own. A request records its cursor. */
function server(expired: string[], deleted: (string | { session_id: string; conversation_id?: string; agent_type?: string; expired_at?: number; deleted_at?: number; last_message_at?: number })[], opts: { fail?: () => boolean; cursors?: (string | null)[] } = {}) {
  // The server holds a last message where the old expiry-less-skew bound sat, unless the row names `last_message_at` itself.
  const withLast = <T extends { expired_at?: number }>(row: T) => (row.expired_at !== undefined && !("last_message_at" in row) ? { last_message_uuid: HELD_UUID, ...row, last_message_at: row.expired_at - 7 * 60_000 } : { last_message_uuid: HELD_UUID, ...row });
  const rows = deleted.map((d) => withLast(typeof d === "string" ? { session_id: d, conversation_id: CONV, deleted_at: 98, expired_at: EXPIRED_AFTER } : { conversation_id: CONV, deleted_at: 98, expired_at: EXPIRED_AFTER, ...d }));
  const half = Math.ceil(rows.length / 2);
  return async (cursor: string | null): Promise<Page> => {
    opts.cursors?.push(cursor);
    if (opts.fail?.()) throw new Error("offline");
    const source = cursor ? (JSON.parse(cursor) as { source: string; cursor: string | null }) : { source: "expired", cursor: null };
    if (source.source === "expired") return { expired: expired.map((session_id) => ({ session_id, delete_at: 99 })), deleted: [], next: JSON.stringify({ source: "deleted", cursor: null }) } as Page;
    if (source.cursor === null) return { expired: [], deleted: rows.slice(0, half), next: JSON.stringify({ source: "deleted", cursor: "p2" }) } as Page;
    return { expired: [], deleted: rows.slice(half), next: null } as Page;
  };
}

function setup(fetchPage: CleanupDeps["fetchPage"], extra: Partial<CleanupDeps["files"]> = {}, more: Partial<CleanupDeps> = {}) {
  const lines: string[] = [];
  const deps: CleanupDeps = {
    signedIn: async () => true,
    fetchPage,
    files: { deletes: () => true, localConversation: () => ({ conversation: CONV }), provenLink: () => "proven", claudeConfigDirs: () => [claude], codexHome: () => codex, isRunning: () => false, isHeld: async () => false, opencodeRunning: async () => false, ...extra },
    log: (line) => lines.push(line),
    now: () => clock,
    ...more,
  };
  return { deps, lines };
}

describe("the daemon cleanup", () => {
  test("an expired session's files stay and are not even listed to the daemon, a deleted one's go", async () => {
    const keepT = transcript(EXPIRED);
    const keepEarlier = rollout(EARLIER);
    const goT = transcript(DELETED);
    const goR = rollout(DELETED);
    const cursors: (string | null)[] = [];
    const { deps, lines } = setup(server([EXPIRED, EARLIER], [DELETED], { cursors }));
    const result = await runTemporaryCleanup(deps);
    expect(result).toEqual({ refreshed: true, deleted: 2, left: 0, waiting: 0 });
    expect(fs.existsSync(keepT) && fs.existsSync(keepEarlier)).toBe(true);
    expect(fs.existsSync(goT) || fs.existsSync(goR)).toBe(false);
    expect(isDeletedTombstone(DELETED)).toBe(true);
    for (const id of [EXPIRED, EARLIER]) expect(isDeletedTombstone(id)).toBe(false);
    // The run starts at the deleted part: the expired list is never read.
    expect(JSON.parse(cursors[0] as string).source).toBe("deleted");
    expect(lines.filter((l) => l.startsWith("deleted ")).length).toBe(2);
  });

  test("what was deleted is dealt with once: the next run does not look again", async () => {
    transcript(DELETED);
    const { deps, lines } = setup(server([], [DELETED]));
    await runTemporaryCleanup(deps);
    const logged = lines.length;
    await runTemporaryCleanup(deps);
    expect(lines.length).toBe(logged);
    expect(unhandledDeleted()).toEqual([]);
  });

  test("the tombstones are on disk after a run, so a restart before the next refresh still skips them", async () => {
    const { deps } = setup(server([EXPIRED], [DELETED]));
    await runTemporaryCleanup(deps);
    forgetTombstoneCache();
    expect(isDeletedTombstone(DELETED)).toBe(true);
  });

  test("a session an agent still runs is waited on, then deleted once the agent is gone", async () => {
    const file = transcript(DELETED);
    let running = true;
    const { deps, lines } = setup(server([], [DELETED]), { isRunning: () => running });
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 0, waiting: 1 });
    expect(fs.existsSync(file)).toBe(true);
    expect(unhandledDeleted(clock)).toEqual([]); // held: not due for 30 minutes
    expect(unhandledDeleted(clock + BUSY_RETRY_MS)).toEqual([DELETED]);
    running = false;
    clock += BUSY_RETRY_MS;
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 1, waiting: 0 });
    expect(fs.existsSync(file)).toBe(false);
    expect(lines.some((l) => l.startsWith("busy "))).toBe(true);
  });

  test("busy sessions in the first slots do not starve the rest: they go behind the ones not yet tried", async () => {
    const busy = Array.from({ length: 25 }, (_, i) => `bbbbbbbb-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`);
    const free = "cccccccc-0000-4000-8000-000000000009";
    for (const id of busy) transcript(id);
    const file = transcript(free);
    const { deps } = setup(server([], [...busy, free]), { isRunning: (id) => id !== free });
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 0, waiting: 25 });
    expect(fs.existsSync(file)).toBe(true);
    // Second run: the 25 busy ones are tried last, so the free one is reached.
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 1 });
    expect(fs.existsSync(file)).toBe(false);
  }, LIMIT);

  test("a handled session the server stops listing is forgotten, so the saved list does not grow without end", async () => {
    transcript(DELETED);
    await runTemporaryCleanup(setup(server([], [DELETED])).deps);
    expect(deletedEntry(DELETED)).toBeDefined();
    await runTemporaryCleanup(setup(server([], [])).deps);
    expect(deletedEntry(DELETED)).toBeUndefined();
  });

  test("a file written after the session expired is left at the hard delete, and the log says so", async () => {
    const file = transcript(DELETED);
    const expiredAt = Date.now() - 4 * RECENT_WRITE_MS;
    fs.utimesSync(file, new Date(expiredAt + RECENT_WRITE_MS), new Date(expiredAt + RECENT_WRITE_MS));
    const { deps, lines } = setup(server([], [{ session_id: DELETED, expired_at: expiredAt }]));
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 0, left: 1 });
    expect(fs.existsSync(file)).toBe(true);
    expect(lines.some((l) => l.startsWith("left claude") && l.includes("newer than the last one the server held"))).toBe(true);
  });

  test("a session of an agent this cleanup does not handle is logged as left, and a Claude file with its exact id still goes", async () => {
    const GEMINI = "dddddddd-0000-4000-8000-000000000001";
    const file = transcript(GEMINI);
    const { deps, lines } = setup(server([], [{ session_id: GEMINI, agent_type: "gemini" }]));
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 1, left: 1 });
    expect(fs.existsSync(file)).toBe(false);
    expect(lines.some((l) => l.startsWith("left other") && l.includes("gemini"))).toBe(true);
    expect(lines.some((l) => l.includes("no local file found"))).toBe(false);
  });

  test("the time of the last message the server held travels from the list to the bound: a Delete now a minute after a message is cleaned up", async () => {
    const SOON = "eeeeeeee-0000-4000-8000-000000000001";
    // The file holds a row 12 minutes ago, newer than the expiry less its skew, and the expiry was a minute after the last message.
    const expiredAt = Date.now() - 11 * 60_000;
    const file = path.join(claude, "projects", "proj", `${SOON}.jsonl`);
    fs.writeFileSync(file, `${JSON.stringify({ type: "user", uuid: HELD_UUID, timestamp: new Date(expiredAt - 60_000).toISOString(), message: { role: "user", content: "hi" } })}\n`);
    fs.utimesSync(file, OLD, OLD);
    const without = setup(server([], [{ session_id: SOON, expired_at: expiredAt }]));
    expect(await runTemporaryCleanup(without.deps)).toMatchObject({ deleted: 0, left: 1 });
    expect(fs.existsSync(file)).toBe(true);
    forgetTombstoneCache();
    fs.rmSync(codecastPath("temporary-tombstones.json"), { force: true });
    const withTime = setup(server([], [{ session_id: SOON, expired_at: expiredAt, last_message_at: expiredAt - 60_000 }]));
    expect(await runTemporaryCleanup(withTime.deps)).toMatchObject({ deleted: 1, left: 0 });
    expect(fs.existsSync(file)).toBe(false);
    expect(deletedEntry(SOON)).toMatchObject({ last_message_at: expiredAt - 60_000, last_message_uuid: HELD_UUID });
  });

  test("a shared store is left with a log line when no store is known", async () => {
    const OC = "ses_0a1b2c3d4e5f6a7b8c9d";
    const left = setup(server([], [OC]));
    expect(await runTemporaryCleanup(left.deps)).toMatchObject({ deleted: 0, left: 1 });
    expect(left.lines.some((l) => l.startsWith("left opencode") && l.includes(OC))).toBe(true);
  });

  test("an unreachable server keeps the saved list gating the sync, and deletes no file: the list may name an id a live session took since", async () => {
    const file = transcript(DELETED);
    const second = transcript(EXPIRED);
    applyServerTombstones({ deleted: [{ session_id: DELETED, deleted_at: 98, expired_at: EXPIRED_AFTER, last_message_at: EXPIRED_AFTER - 7 * 60_000, last_message_uuid: HELD_UUID }] });
    const down = setup(async () => { throw new Error("offline"); });
    expect(await runTemporaryCleanup(down.deps)).toEqual({ refreshed: false, deleted: 0, left: 0, waiting: 0 });
    expect(isDeletedTombstone(DELETED)).toBe(true);
    expect(fs.existsSync(file) && fs.existsSync(second)).toBe(true);
    expect(deletedEntry(DELETED)?.handled_at).toBeUndefined();
    expect(down.lines.some((l) => l.startsWith("deleted ") || l.startsWith("left ") || l.includes("no local file"))).toBe(false);
    // The server answers again: the same saved entry is dealt with in that run.
    expect(await runTemporaryCleanup(setup(server([], [DELETED])).deps)).toMatchObject({ refreshed: true, deleted: 1 });
    expect(fs.existsSync(file)).toBe(false);
  });

  test("a list that never ends is not read as a finished one: nothing is pruned and no file goes", async () => {
    const file = transcript(DELETED);
    applyServerTombstones({ deleted: [{ session_id: DELETED, deleted_at: 98, expired_at: EXPIRED_AFTER, last_message_at: EXPIRED_AFTER - 7 * 60_000, last_message_uuid: HELD_UUID }] });
    let pages = 0;
    const endless = setup(async () => { pages++; return { expired: [], deleted: [], next: JSON.stringify({ source: "deleted", cursor: `p${pages}` }) } as Page; });
    expect(await runTemporaryCleanup(endless.deps)).toEqual({ refreshed: false, deleted: 0, left: 0, waiting: 0 });
    expect(pages).toBeGreaterThan(100);
    expect(isDeletedTombstone(DELETED)).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
    expect(endless.lines.some((l) => l.includes("did not end"))).toBe(true);
  });

  test("an id the server stopped listing (an ordinary session took it) is not touched, and its transcript syncs again", async () => {
    const file = transcript(DELETED);
    applyServerTombstones({ deleted: [{ session_id: DELETED, deleted_at: 98, expired_at: EXPIRED_AFTER, last_message_at: EXPIRED_AFTER - 7 * 60_000, last_message_uuid: HELD_UUID }] });
    expect(await runTemporaryCleanup(setup(server([], [])).deps)).toMatchObject({ refreshed: true, deleted: 0 });
    expect(fs.existsSync(file)).toBe(true);
    expect(isDeletedTombstone(DELETED)).toBe(false);
    expect(deletedEntry(DELETED)).toBeUndefined();
  });

  test("a session that was never listed is untouched", async () => {
    const file = transcript("cccccccc-0000-4000-8000-000000000001");
    await runTemporaryCleanup(setup(server([EXPIRED], [DELETED])).deps);
    expect(fs.existsSync(file)).toBe(true);
    expect(isDeletedTombstone("cccccccc-0000-4000-8000-000000000001")).toBe(false);
  });
});

describe("what a failed or unauthenticated read must not do", () => {
  test("a read that fails leaves the saved list alone: a handled entry is not pruned", async () => {
    transcript(DELETED);
    await runTemporaryCleanup(setup(server([], [DELETED])).deps);
    expect(deletedEntry(DELETED)?.handled_at).toBeDefined();
    const down = setup(async () => { throw new Error("the api token is not valid"); });
    expect(await runTemporaryCleanup(down.deps)).toMatchObject({ refreshed: false });
    expect(deletedEntry(DELETED)?.handled_at).toBeDefined();
    forgetTombstoneCache();
    expect(isDeletedTombstone(DELETED)).toBe(true);
  });

  test("without a token nothing runs: no read, no prune, no cleanup, even of a session the saved list calls deleted", async () => {
    const file = transcript(DELETED);
    await runTemporaryCleanup(setup(server([], [DELETED]), { isRunning: () => true }).deps);
    const handled = transcript("cccccccc-0000-4000-8000-0000000000aa");
    markHandled(DELETED);
    forgetTombstoneCache();
    let fetched = 0;
    const out = setup(async () => { fetched++; return { expired: [], deleted: [], next: null } as Page; }, {}, { signedIn: async () => false });
    expect(await runTemporaryCleanup(out.deps)).toEqual({ refreshed: false, deleted: 0, left: 0, waiting: 0 });
    expect(fetched).toBe(0);
    expect(deletedEntry(DELETED)).toBeDefined();
    expect(fs.existsSync(file) && fs.existsSync(handled)).toBe(true);
    expect(out.lines).toEqual([]);
  });
});

describe("a session an agent holds is not retried at once", () => {
  test("it waits 30 minutes, and the Codex tree is not walked meanwhile", async () => {
    const file = rollout(DELETED);
    let walks = 0;
    const { deps } = setup(server([], [DELETED]), { isRunning: () => true, codexHome: () => (walks++, codex) });
    expect(await runTemporaryCleanup(deps)).toMatchObject({ waiting: 1 });
    expect(walks).toBe(1);
    clock += BUSY_RETRY_MS - 1;
    expect(await runTemporaryCleanup(deps)).toMatchObject({ waiting: 0 });
    expect(walks).toBe(1);
    clock += 1;
    expect(await runTemporaryCleanup(deps)).toMatchObject({ waiting: 1 });
    expect(walks).toBe(2);
    expect(fs.existsSync(file)).toBe(true);
  });

  test("an unchanged list does not rewrite the saved file", async () => {
    transcript(DELETED);
    const { deps } = setup(server([], [DELETED]));
    await runTemporaryCleanup(deps);
    const saved = codecastPath("temporary-tombstones.json");
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(saved, old, old);
    await runTemporaryCleanup(deps);
    expect(fs.statSync(saved).mtimeMs).toBe(old.getTime());
  });
});

describe("a tombstone with no recorded expiry time", () => {
  test("its files are left, not deleted, and the log says why", async () => {
    const file = transcript(DELETED);
    const { deps, lines } = setup(server([], [{ session_id: DELETED, expired_at: undefined, deleted_at: clock - 3_600_000 }]));
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 0, left: 1 });
    expect(fs.existsSync(file)).toBe(true);
    expect(lines.some((l) => l.startsWith("left claude") && l.includes("names no last message"))).toBe(true);
  });
});

describe("the failure log", () => {
  test("a failure is logged again once six hours passed, not only the first of a streak", async () => {
    const down = setup(async () => { throw new Error("offline"); });
    await runTemporaryCleanup(down.deps);
    clock += 4 * 3_600_000;
    await runTemporaryCleanup(down.deps);
    expect(down.lines.filter((l) => l.includes("could not read")).length).toBe(1);
    clock += 4 * 3_600_000; // eight hours since the line, though only four since the last failure
    await runTemporaryCleanup(down.deps);
    expect(down.lines.filter((l) => l.includes("could not read")).length).toBe(2);
  });
});

describe("the real dependencies", () => {
  test("the running check sees a Codex app-server thread the daemon holds, and the OpenCode stores are the machine's own", async () => {
    const home = path.join(scratch, "home");
    const previous = process.env.HOME;
    process.env.HOME = home;
    try {
      // No `ps` or `lsof` runs here: both probes are replaced.
      const deps = await realCleanupDeps({ psLines: async () => "vim notes.md", lsof: async () => ({ code: 1, stdout: "", stderr: "" }) });
      const id = crypto.randomUUID();
      expect(await deps.files.isRunning(id)).toBe(false);
      fs.writeFileSync(codecastPath("app-server-threads.json"), JSON.stringify({ "conversation-1": { threadId: id, updatedAt: Date.now() } }));
      expect(await deps.files.isRunning(id)).toBe(true);
      expect(deps.files.opencodeStores?.()).toEqual([{ path: path.join(home, ".local", "share", "opencode", "opencode.db"), profile: null }]);
      expect(await deps.files.isHeld("/x")).toBe(false);
      expect(await deps.files.opencodeRunning()).toBe(false);
      const failing = await realCleanupDeps({ psLines: async () => null, lsof: async () => ({ code: null, stdout: "", stderr: "" }) });
      expect(await failing.files.isRunning(id)).toBe(true);
      expect(await failing.files.isHeld("/x")).toBe(true);
      expect(await failing.files.opencodeRunning()).toBe(true);
    } finally {
      process.env.HOME = previous;
      fs.rmSync(codecastPath("app-server-threads.json"), { force: true });
    }
  });
});

describe.skipIf(process.getuid?.() === 0)("a folder that cannot be read is tried again, not marked handled", () => {
  test("the session is waiting, its entry stays unhandled, and a later run deletes once the folder opens", async () => {
    const file = transcript(DELETED);
    const proj = path.dirname(file);
    const { deps, lines } = setup(server([], [DELETED]));
    fs.chmodSync(proj, 0o000);
    try {
      expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 0, left: 0, waiting: 1 });
    } finally { fs.chmodSync(proj, 0o700); }
    expect(fs.existsSync(file)).toBe(true);
    expect(deletedEntry(DELETED)?.handled_at).toBeUndefined();
    expect(deletedEntry(DELETED)?.busy_at).toBeDefined();
    expect(lines.some((l) => l.startsWith("busy claude") && l.includes("cannot be read"))).toBe(true);
    expect(lines.some((l) => l.includes("no local file found"))).toBe(false);
    clock += BUSY_RETRY_MS;
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 1, waiting: 0 });
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe.skipIf(process.getuid?.() === 0)("an unlink that fails is tried again, not final", () => {
  test("the session is waiting with its tries counted, nothing is marked handled, and a later run deletes once the folder allows it", async () => {
    const file = transcript(DELETED);
    const proj = path.dirname(file);
    const { deps, lines } = setup(server([], [DELETED]));
    fs.chmodSync(proj, 0o500);
    try {
      expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 0, left: 0, waiting: 1 });
    } finally { fs.chmodSync(proj, 0o700); }
    expect(fs.existsSync(file)).toBe(true);
    expect(deletedEntry(DELETED)).toMatchObject({ busy_tries: 1 });
    expect(deletedEntry(DELETED)?.handled_at).toBeUndefined();
    expect(lines.some((l) => l.startsWith("busy claude") && l.includes("could not remove"))).toBe(true);
    clock += BUSY_RETRY_MS;
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 1, waiting: 0 });
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("the real running check reads Claude's registry strictly", () => {
  test("a sessions folder that cannot be listed holds every session, a missing one holds none", async () => {
    const home = path.join(scratch, "home-claude-registry");
    const previous = process.env.HOME;
    process.env.HOME = home;
    try {
      const deps = await realCleanupDeps({ psLines: async () => "vim notes.md", lsof: async () => ({ code: 1, stdout: "", stderr: "" }) });
      const id = crypto.randomUUID();
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
      expect(await deps.files.isRunning(id)).toBe(false);
      fs.writeFileSync(path.join(home, ".claude", "sessions"), "not a folder");
      expect(await deps.files.isRunning(id)).toBe(true);
    } finally {
      process.env.HOME = previous;
    }
  });
});

describe("a session whose file is not found", () => {
  test("is looked for again, a file that shows up later goes, and after the last try it is handled for good", async () => {
    const GONE = "bbbbbbbb-0000-4000-8000-0000000000f1";
    const { deps, lines } = setup(server([], [GONE]));
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 0, left: 0, waiting: 0 });
    expect(deletedEntry(GONE)?.handled_at).toBeUndefined();
    expect(lines.some((l) => l.includes("no local file found") && l.includes("again later"))).toBe(true);
    const file = transcript(GONE); // a sync that finished after the first look
    clock += BUSY_SLOW_RETRY_MS;
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 1 });
    expect(fs.existsSync(file)).toBe(false);
    expect(deletedEntry(GONE)?.handled_at).toBeDefined();
  });

  test("is handled after NOT_FOUND_TRIES looks with nothing there, and not looked at again", async () => {
    const GONE = "bbbbbbbb-0000-4000-8000-0000000000f2";
    const { deps } = setup(server([], [GONE]));
    for (let i = 0; i < NOT_FOUND_TRIES; i++) {
      expect(deletedEntry(GONE)?.handled_at).toBeUndefined();
      await runTemporaryCleanup(deps);
      clock += BUSY_SLOW_RETRY_MS;
    }
    expect(deletedEntry(GONE)?.handled_at).toBeDefined();
    expect(unhandledDeleted(clock)).toEqual([]);
  });
});

describe("the machine's own record proves whose file it is", () => {
  test("the id is linked to the conversation the server purged: the file goes", async () => {
    const file = transcript(DELETED);
    const { deps } = setup(server([], [DELETED]), { localConversation: () => ({ conversation: CONV }) });
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 1 });
    expect(fs.existsSync(file)).toBe(false);
  });

  test("the id is linked to a kept session's conversation (T2) while the server lists it as T1's: the file stays, and is not tried again", async () => {
    const file = transcript(DELETED);
    const { deps, lines } = setup(server([], [DELETED]), { localConversation: () => ({ conversation: "conv-t2-kept" }) });
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 0, left: 1, waiting: 0 });
    expect(fs.existsSync(file)).toBe(true);
    expect(lines.some((l) => l.startsWith("left ") && l.includes("another conversation"))).toBe(true);
    expect(deletedEntry(DELETED)?.handled_at).toBeDefined();
  });

  test("no entry for the id, and no conversation in the server's row: the file stays", async () => {
    const a = transcript(DELETED);
    const noEntry = await runTemporaryCleanup(setup(server([], [DELETED]), { localConversation: () => ({ conversation: null }) }).deps);
    expect(noEntry).toMatchObject({ deleted: 0, left: 1 });
    forgetTombstoneCache();
    fs.rmSync(codecastPath("temporary-tombstones.json"), { force: true });
    const noConversation = await runTemporaryCleanup(setup(server([], [{ session_id: DELETED, conversation_id: undefined }])).deps);
    expect(noConversation).toMatchObject({ deleted: 0, left: 1 });
    expect(fs.existsSync(a)).toBe(true);
  });

  test("a record that cannot be read is tried again, and the file goes once it can be", async () => {
    const file = transcript(DELETED);
    let record: { conversation: string | null } | "unreadable" = "unreadable";
    const { deps } = setup(server([], [DELETED]), { localConversation: () => record });
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 0, waiting: 1 });
    expect(deletedEntry(DELETED)?.handled_at).toBeUndefined();
    record = { conversation: CONV };
    clock += BUSY_RETRY_MS;
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 1 });
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("the local log", () => {
  test("lines go to a file in the codecast dir, and the file stays bounded", () => {
    for (let i = 0; i < 4000; i++) appendCleanupLog(`deleted claude /tmp/x/${"a".repeat(80)} of session ${i}`);
    const file = codecastPath("temporary-cleanup.log");
    expect(fs.statSync(file).size).toBeLessThan(260 * 1024);
    expect(fs.readFileSync(file, "utf8")).toContain("of session 3999");
  });
});

describe("how often the whole list is read", () => {
  const MIN = 60_000;
  /** The same server as `server`, counting the calls it gets. */
  const counted = (rows: Parameters<typeof server>[1], opts: { fail?: () => boolean } = {}) => {
    const cursors: (string | null)[] = [];
    return { cursors, deps: () => Promise.resolve(setup(server([], rows, { ...opts, cursors })).deps) };
  };
  const reads = (c: { cursors: (string | null)[] }) => c.cursors.length / 2; // two pages of the deleted list per read

  test("once at the start, then not on the 5 minute ticks, then again an hour after the last full read", async () => {
    resetReadSchedule();
    transcript(DELETED);
    const c = counted([DELETED]);
    const t0 = Date.now();
    expect(await maintainTemporaryCleanup({ now: t0, deps: c.deps })).toMatchObject({ refreshed: true, deleted: 1 });
    for (let minutes = 5; minutes < 60; minutes += 5) expect(await maintainTemporaryCleanup({ now: t0 + minutes * MIN, deps: c.deps })).toBeNull();
    expect(reads(c)).toBe(1);
    expect(await maintainTemporaryCleanup({ now: t0 + READ_EVERY_MS, deps: c.deps })).toMatchObject({ refreshed: true });
    expect(reads(c)).toBe(2);
  });

  test("a read that failed is tried again on the next tick, and the hour counts from the one that finished", async () => {
    resetReadSchedule();
    let down = true;
    const c = counted([DELETED], { fail: () => down });
    const t0 = Date.now();
    expect(await maintainTemporaryCleanup({ now: t0, deps: c.deps })).toMatchObject({ refreshed: false });
    down = false;
    expect(await maintainTemporaryCleanup({ now: t0 + 5 * MIN, deps: c.deps })).toMatchObject({ refreshed: true });
    expect(await maintainTemporaryCleanup({ now: t0 + 10 * MIN, deps: c.deps })).toBeNull();
    expect(await maintainTemporaryCleanup({ now: t0 + 5 * MIN + READ_EVERY_MS, deps: c.deps })).toMatchObject({ refreshed: true });
  });

  test("after a failed read the next try waits twice as long each time, up to an hour, and a finished read starts it over", async () => {
    resetReadSchedule();
    let down = true;
    const c = counted([DELETED], { fail: () => down });
    const t0 = Date.now();
    const tryAt = async (minutes: number) => maintainTemporaryCleanup({ now: t0 + minutes * MIN, deps: c.deps });
    expect(await tryAt(0)).toMatchObject({ refreshed: false }); // wait 5
    expect(await tryAt(4)).toBeNull();
    expect(await tryAt(5)).toMatchObject({ refreshed: false }); // wait 10
    expect(await tryAt(14)).toBeNull();
    expect(await tryAt(15)).toMatchObject({ refreshed: false }); // wait 20
    expect(await tryAt(34)).toBeNull();
    expect(await tryAt(35)).toMatchObject({ refreshed: false }); // wait 40
    expect(await tryAt(74)).toBeNull();
    expect(await tryAt(75)).toMatchObject({ refreshed: false }); // wait 80, capped at 60
    expect(await tryAt(134)).toBeNull();
    expect(await tryAt(135)).toMatchObject({ refreshed: false });
    expect(c.cursors.length).toBe(6); // one call per attempt, none on the skipped ticks
    down = false;
    expect(await tryAt(195)).toMatchObject({ refreshed: true });
    down = true;
    // A read that finished starts the count over: the next failure waits 5 minutes again.
    expect(await tryAt(195 + 60)).toMatchObject({ refreshed: false });
    expect(await tryAt(195 + 64)).toBeNull();
    down = false;
    expect(await tryAt(195 + 65)).toMatchObject({ refreshed: true });
  });

  test("sessions the run did not reach make the next tick read again, and only then", async () => {
    resetReadSchedule();
    const ids = Array.from({ length: 30 }, (_, i) => `ffffffff-0000-4000-8000-${String(i).padStart(12, "0")}`);
    for (const id of ids) transcript(id);
    const c = counted(ids);
    const t0 = Date.now();
    expect(await maintainTemporaryCleanup({ now: t0, deps: c.deps })).toMatchObject({ deleted: 25, more: true });
    expect(await maintainTemporaryCleanup({ now: t0 + 5 * MIN, deps: c.deps })).toMatchObject({ refreshed: true, deleted: 5 });
    expect(await maintainTemporaryCleanup({ now: t0 + 10 * MIN, deps: c.deps })).toBeNull();
  }, LIMIT);

  test("a session an agent holds is tried again in the first run that reads after its retry time, and nothing is removed in a tick that does not read", async () => {
    resetReadSchedule();
    const file = transcript(DELETED);
    let running = true;
    const mk = () => Promise.resolve(setup(server([], [DELETED]), { isRunning: () => running }).deps);
    const t0 = Date.now();
    expect(await maintainTemporaryCleanup({ now: t0, deps: mk })).toMatchObject({ waiting: 1, deleted: 0 });
    running = false;
    clock = t0 + BUSY_RETRY_MS + MIN; // the retry time is past, but the tick below does not read
    expect(await maintainTemporaryCleanup({ now: t0 + BUSY_RETRY_MS + MIN, deps: mk })).toBeNull();
    expect(fs.existsSync(file)).toBe(true);
    clock = t0 + READ_EVERY_MS;
    expect(await maintainTemporaryCleanup({ now: t0 + READ_EVERY_MS, deps: mk })).toMatchObject({ deleted: 1 });
    expect(fs.existsSync(file)).toBe(false);
  });
});
