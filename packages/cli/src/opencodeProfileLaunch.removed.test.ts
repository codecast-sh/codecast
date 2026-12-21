// A profile removed from this machine: its sessions are refused on the machine's login, unless the machine's own store
// holds them too, and the removed list is capped. OpenCode itself is a stub on PATH that only answers --version.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CachedJsonStore } from "./cachedJsonStore.js";
import { opencodeProfileDirs } from "./opencodeProfileEnv.js";
import { opencodeProfileDbPath, reconcileOpencodeProfileStores, stopOpencodeProfileStores } from "./opencodeProfileStores.js";
import { registerOpencodeStore, registeredOpencodeStores, removedOpencodeProfileOfSession, rememberOpencodeStore, unregisterOpencodeStore } from "./opencodeStorage.js";
import {
  OpencodeProfileRefusedError,
  noteOpencodeProfileOfMessage,
  opencodeResumeLaunch as opencodeResumePlan,
  opencodeResumeProblem,
  resetOpencodeVersionProbeForTests,
  type OpencodeProfileRow,
} from "./opencodeProfileLaunch.js";
import { childDone, spawn } from "./proc.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";

let root: string;
let home: string;
let stub: string;
let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = { ...process.env };
  root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-removed-"));
  home = path.join(root, "home");
  stub = path.join(root, "stub");
  fs.mkdirSync(home);
  fs.mkdirSync(stub);
  pointCodecastDir(path.join(root, "codecast"));
  process.env.HOME = home;
  process.env.PATH = `${stub}:/usr/bin:/bin`;
  resetOpencodeVersionProbeForTests();
  fs.writeFileSync(path.join(stub, "opencode"), '#!/bin/sh\necho "opencode v2.5.1"\n', { mode: 0o755 });
});

afterEach(() => {
  stopOpencodeProfileStores();
  for (const [dbPath] of registeredOpencodeStores()) unregisterOpencodeStore(dbPath);
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  fs.rmSync(root, { recursive: true, force: true });
});

const configDir = (): string => path.join(root, "codecast");
const filesMade = (): string[] => (fs.existsSync(configDir()) ? fs.readdirSync(configDir()) : []);

/** A profile as `cast opencode profile add` leaves it. */
function addProfile(id: string): void {
  const { data, config, state } = opencodeProfileDirs(id);
  for (const d of [data, config, state]) fs.mkdirSync(path.join(d, "opencode"), { recursive: true });
}

/** A session in a store of its own. */
function seed(file: string, sessionId: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.run("CREATE TABLE IF NOT EXISTS session(id TEXT,directory TEXT,title TEXT,version TEXT,project_id TEXT,slug TEXT,time_created INTEGER,time_updated INTEGER,parent_id TEXT,agent TEXT)");
  db.run("INSERT INTO session VALUES(?,?,?,?,?,?,?,?,?,?)", [sessionId, "/cwd", "t", "1", "p", "s", 1, 1, null, null]);
  db.close();
}
/** The store the machine's OpenCode keeps under HOME. */
const machineDb = (): string => path.join(home, ".local", "share", "opencode", "opencode.db");

/** A server whose row for each conversation is what the test says, as SyncService answers; it records session errors. */
function server(rows: Record<string, OpencodeProfileRow | null> = {}) {
  const errors: [string, string | undefined][] = [];
  return {
    errors,
    getProjectInfo: async (id: string) => rows[id] ?? null,
    setSessionError: async (id: string, error?: string) => { errors.push([id, error]); },
  };
}

/** The launch of a resume, as the daemon makes it. */
async function opencodeResumeLaunch(s: ReturnType<typeof server>, conversationId: string | undefined, sessionId: string) {
  const plan = await opencodeResumePlan(s, conversationId, sessionId);
  if (!plan) return null;
  return { id: plan.id, command: async (line: string) => (await plan.prepare(line))[1], prefix: async () => (await plan.prepare("opencode"))[0] };
}

describe("a profile removed from this machine", () => {
  const SES = "ses_removed";
  const host = { register: () => {}, log: () => {} };
  /** The session is in `work`'s store, announced; then the profile is removed and the inventory drops its store. */
  function removeWork(sessions: string[] = [SES], inStore = true): void {
    addProfile("work");
    const work = opencodeProfileDbPath("work");
    if (inStore) for (const id of sessions) seed(work, id);
    reconcileOpencodeProfileStores(["work"], host);
    for (const id of sessions) rememberOpencodeStore(id, work);
    fs.rmSync(opencodeProfileDirs("work").dir, { recursive: true });
    reconcileOpencodeProfileStores([], host);
    expect(registeredOpencodeStores()).toEqual([]);
  }

  test("a resume of a session with no profile on its row is refused, naming the profile, and nothing is rebuilt in the machine's store", async () => {
    removeWork();
    expect(removedOpencodeProfileOfSession(SES)).toBe("work");
    const s = server({ c1: { opencode_profile: null } });
    noteOpencodeProfileOfMessage("c1", { conversation_opencode_profile: null });
    const err = await opencodeResumeLaunch(s, "c1", SES).catch((e) => e);
    expect(err).toBeInstanceOf(OpencodeProfileRefusedError);
    expect(err.message).toContain('"work"');
    expect(s.errors).toEqual([["c1", err.message]]);
    expect(filesMade().filter((f) => f.endsWith(".sh"))).toEqual([]);
  });

  test("the resume_session preflight refuses it, with a plain resume as well as a fork or a rebuild", async () => {
    removeWork();
    for (const flags of [{}, { fork: true }, { force_reconstitute: true }]) {
      const s = server();
      const problem = await opencodeResumeProblem(s, { session_id: SES, opencode_profile: null, ...flags }, "c1");
      expect(problem).toContain('"work"');
      expect(problem).toContain("removed");
      expect(s.errors).toEqual([["c1", problem]]);
    }
  });

  test("a fork of one is refused through its parent", async () => {
    removeWork();
    const problem = await opencodeResumeProblem(server(), { session_id: "ses_child", opencode_profile: null, fork_api: true, parent_session_id: SES }, "c2");
    expect(problem).toContain('"work"');
  });

  test("a session that was never in a profile store, and a profile only stopped (a daemon shutting down), are not refused", async () => {
    addProfile("work");
    seed(opencodeProfileDbPath("work"), "ses_kept");
    reconcileOpencodeProfileStores(["work"], host);
    rememberOpencodeStore("ses_kept", opencodeProfileDbPath("work"));
    stopOpencodeProfileStores();
    expect(removedOpencodeProfileOfSession("ses_kept")).toBeNull();
    seed(machineDb(), "ses_machine");
    removeWork();
    expect(removedOpencodeProfileOfSession(SES)).toBe("work");
    expect(removedOpencodeProfileOfSession("ses_machine")).toBeNull();
    expect(await opencodeResumeProblem(server(), { session_id: "ses_machine", opencode_profile: null, fork: true }, "c3")).toBeUndefined();
  });

  test("restoring the profile gives the session back to it", async () => {
    removeWork();
    addProfile("work");
    seed(opencodeProfileDbPath("work"), SES); // the restored profile holds the session again
    reconcileOpencodeProfileStores(["work"], host);
    const s = server({ c1: { opencode_profile: null } });
    noteOpencodeProfileOfMessage("c1", { conversation_opencode_profile: null });
    expect((await opencodeResumeLaunch(s, "c1", SES))?.id).toBe("work");
    expect(removedOpencodeProfileOfSession(SES)).toBeNull();
  });

  test("a profile seeded with a copy of the machine store: removing it leaves the machine's own sessions resumable", async () => {
    seed(machineDb(), "ses_machine");
    removeWork([SES, "ses_machine"]); // `work` held a copy of the machine's session too
    expect(removedOpencodeProfileOfSession("ses_machine")).toBe("work");
    const s = server({ c1: { opencode_profile: null } });
    noteOpencodeProfileOfMessage("c1", { conversation_opencode_profile: null });
    expect(await opencodeResumeLaunch(s, "c1", "ses_machine")).toBeNull();
    expect(await opencodeResumeProblem(server(), { session_id: "ses_machine", opencode_profile: null }, "c1")).toBeUndefined();
    expect(await opencodeResumeProblem(server(), { session_id: "ses_machine", opencode_profile: null, fork: true }, "c1")).toBeUndefined();
    expect(s.errors).toEqual([]);
    // The one only `work` held stays refused.
    expect(await opencodeResumeProblem(server(), { session_id: SES, opencode_profile: null }, "c1")).toContain("removed");
  });

  test("a fork whose parent both stores held is not refused, and one whose parent only `work` held is", async () => {
    seed(machineDb(), "ses_machine");
    removeWork([SES, "ses_machine"]);
    const fork = (parent: string) => ({ session_id: "ses_child", opencode_profile: null, fork_api: true, parent_session_id: parent });
    expect(await opencodeResumeProblem(server(), fork("ses_machine"), "c2")).toBeUndefined();
    expect(await opencodeResumeProblem(server(), fork(SES), "c2")).toContain("removed");
  });

  test("a parent a still-registered profile and the machine both hold is the machine's, so its fork is not refused", async () => {
    seed(machineDb(), "ses_machine");
    addProfile("work");
    const work = opencodeProfileDbPath("work");
    seed(work, "ses_machine");
    seed(work, SES);
    registerOpencodeStore(work, "work");
    rememberOpencodeStore("ses_machine", work); // the daemon heard it in `work`'s store, which the machine's store holds too
    const fork = (parent: string) => ({ session_id: "ses_child", opencode_profile: null, fork_api: true, parent_session_id: parent });
    expect(await opencodeResumeProblem(server(), fork("ses_machine"), "c2")).toBeUndefined();
    expect(await opencodeResumeProblem(server(), fork(SES), "c2")).toContain("can't be forked");
  });

  test("a removal made by another process, after the daemon read the list, is seen without a restart", async () => {
    expect(removedOpencodeProfileOfSession(SES)).toBeNull(); // the daemon's read: the list is cached from here on
    // `cast opencode profile remove work` in a terminal: a process of its own writes the list and exits.
    const script = path.join(root, "remove-from-terminal.ts");
    fs.writeFileSync(script, `import { rememberRemovedProfileSessions } from ${JSON.stringify(path.join(import.meta.dir, "opencodeStorage.ts"))};\nrememberRemovedProfileSessions([${JSON.stringify(SES)}], "work");\n`);
    const child = spawn(process.execPath, [script], { stdio: "ignore", env: { ...process.env, CODECAST_DIR: configDir() } });
    expect(await childDone(child)).toBe(0);
    expect(fs.readFileSync(path.join(configDir(), "opencode-removed-profile-sessions.json"), "utf-8")).toContain(SES);
    expect(removedOpencodeProfileOfSession(SES)).toBe("work");
    const s = server({ c1: { opencode_profile: null } });
    expect(await opencodeResumeProblem(s, { session_id: SES, opencode_profile: null }, "c1")).toContain("removed");
  });

  test("the list is capped: the oldest sessions are forgotten first", () => {
    const ids = Array.from({ length: 2_010 }, (_, i) => `ses_n${i}`);
    removeWork(ids, false);
    expect(removedOpencodeProfileOfSession("ses_n0")).toBeNull();
    expect(removedOpencodeProfileOfSession("ses_n9")).toBeNull();
    expect(removedOpencodeProfileOfSession("ses_n10")).toBe("work");
    expect(removedOpencodeProfileOfSession("ses_n2009")).toBe("work");
  });
});

describe("a store with 20,000 sessions removed with its profile", () => {
  test("ends at the cap with the newest kept, and the list is trimmed once, not once per session", () => {
    addProfile("work");
    const work = opencodeProfileDbPath("work");
    registerOpencodeStore(work, "work");
    const total = 20_000;
    for (let i = 0; i < total; i++) rememberOpencodeStore(`ses_big${i}`, work);
    // Counted rather than timed, so a slow runner can't fail it: one read of the whole list, not one per session.
    const getAll = spyOn(CachedJsonStore.prototype, "getAll");
    unregisterOpencodeStore(work, true);
    expect(getAll.mock.calls.length).toBeLessThanOrEqual(1);
    getAll.mockRestore();
    expect(removedOpencodeProfileOfSession("ses_big0")).toBeNull();
    expect(removedOpencodeProfileOfSession(`ses_big${total - 2_001}`)).toBeNull();
    expect(removedOpencodeProfileOfSession(`ses_big${total - 2_000}`)).toBe("work");
    expect(removedOpencodeProfileOfSession(`ses_big${total - 1}`)).toBe("work");
  });
});
