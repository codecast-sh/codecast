import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { codecastPath } from "./codecastDir.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { RECENT_WRITE_MS } from "./temporaryLocalFiles.js";
import { appendCleanupLog, runTemporaryCleanup, type CleanupDeps } from "./temporaryCleanup.js";
import { forgetTombstoneCache, isTombstoned, unhandledDeleted } from "./temporaryTombstones.js";

const isolated = isolateCodecastDir("temporary-cleanup-");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-cleanup-agents-"));
afterAll(() => {
  isolated.restore();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const EXPIRED = "aaaaaaaa-0000-4000-8000-000000000001";
const EARLIER = "aaaaaaaa-0000-4000-8000-000000000002";
const DELETED = "bbbbbbbb-0000-4000-8000-000000000001";
const OLD = new Date(Date.now() - 2 * RECENT_WRITE_MS);

let n = 0;
let claude: string;
let codex: string;
beforeEach(() => {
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
  fs.writeFileSync(file, "{}\n");
  fs.utimesSync(file, OLD, OLD);
  return file;
}

type Page = Awaited<ReturnType<CleanupDeps["fetchPage"]>>;

/** The server's list as two pages, the way a long list arrives. */
function server(expired: string[], deleted: string[], opts: { fail?: () => boolean } = {}) {
  const pages: Page[] = [
    { expired: expired.map((session_id) => ({ session_id, delete_at: 99 })), deleted: [], next: "second" },
    { expired: [], deleted: deleted.map((session_id) => ({ session_id, deleted_at: 98 })), next: null },
  ];
  return async (cursor: string | null) => {
    if (opts.fail?.()) throw new Error("offline");
    return pages[cursor === null ? 0 : 1];
  };
}

function setup(fetchPage: CleanupDeps["fetchPage"], extra: Partial<CleanupDeps["files"]> = {}) {
  const lines: string[] = [];
  const deps: CleanupDeps = {
    fetchPage,
    files: { claudeConfigDirs: () => [claude], codexHome: () => codex, isRunning: () => false, ...extra },
    log: (line) => lines.push(line),
  };
  return { deps, lines };
}

describe("the daemon cleanup", () => {
  test("an expired session's files stay and a deleted one's go, with both tombstoned", async () => {
    const keepT = transcript(EXPIRED);
    const keepEarlier = rollout(EARLIER);
    const goT = transcript(DELETED);
    const goR = rollout(DELETED);
    const { deps, lines } = setup(server([EXPIRED, EARLIER], [DELETED]));
    const result = await runTemporaryCleanup(deps);
    expect(result).toEqual({ refreshed: true, deleted: 2, left: 0, waiting: 0 });
    expect(fs.existsSync(keepT) && fs.existsSync(keepEarlier)).toBe(true);
    expect(fs.existsSync(goT) || fs.existsSync(goR)).toBe(false);
    for (const id of [EXPIRED, EARLIER, DELETED]) expect(isTombstoned(id)).toBe(true);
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
    expect(isTombstoned(EXPIRED)).toBe(true);
    expect(isTombstoned(DELETED)).toBe(true);
  });

  test("a session an agent still runs is waited on, then deleted once the agent is gone", async () => {
    const file = transcript(DELETED);
    let running = true;
    const { deps, lines } = setup(server([], [DELETED]), { isRunning: () => running });
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 0, waiting: 1 });
    expect(fs.existsSync(file)).toBe(true);
    expect(unhandledDeleted()).toEqual([DELETED]);
    running = false;
    expect(await runTemporaryCleanup(deps)).toMatchObject({ deleted: 1, waiting: 0 });
    expect(fs.existsSync(file)).toBe(false);
    expect(lines.some((l) => l.startsWith("busy "))).toBe(true);
  });

  test("a shared store is left with a log line, and deleted through an injected agent command", async () => {
    const OC = "ses_0a1b2c3d4e5f6a7b8c9d";
    const left = setup(server([], [OC]));
    expect(await runTemporaryCleanup(left.deps)).toMatchObject({ deleted: 0, left: 1 });
    expect(left.lines.some((l) => l.startsWith("left opencode") && l.includes(OC))).toBe(true);

    fs.rmSync(codecastPath("temporary-tombstones.json"));
    forgetTombstoneCache();
    const calls: string[][] = [];
    const run = setup(server([], [OC]), { runAgent: async (command, args) => (calls.push([command, ...args]), { code: 0, output: "" }) });
    expect(await runTemporaryCleanup(run.deps)).toMatchObject({ deleted: 1, left: 0 });
    expect(calls).toEqual([["opencode", "session", "delete", OC]]);
  });

  test("an unreachable server uses the saved list: the tombstone holds and the files of a deleted session still go", async () => {
    let down = false;
    const fetchPage = server([EXPIRED], [], { fail: () => down });
    const first = setup(fetchPage);
    await runTemporaryCleanup(first.deps);
    const file = transcript(EXPIRED);
    down = true;
    const second = setup(fetchPage);
    expect(await runTemporaryCleanup(second.deps)).toMatchObject({ refreshed: false });
    expect(isTombstoned(EXPIRED)).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
  });

  test("a session that was never listed is untouched", async () => {
    const file = transcript("cccccccc-0000-4000-8000-000000000001");
    await runTemporaryCleanup(setup(server([EXPIRED], [DELETED])).deps);
    expect(fs.existsSync(file)).toBe(true);
    expect(isTombstoned("cccccccc-0000-4000-8000-000000000001")).toBe(false);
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
