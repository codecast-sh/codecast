// Two stores, one daemon: a machine OpenCode database and a profile's own. The profile
// DB sits where a profile's XDG tree puts it (<profile>/data/opencode/opencode.db) and
// is built with the same schema the machine one uses.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  OpencodeStorageWatcher,
  assembleOpencodeSession,
  launchedInOpencodeStore,
  opencodeDbPath,
  opencodeProfileResumeRefusal,
  opencodeStoreProfileId,
  registerOpencodeStore,
  rememberOpencodeProfileIds,
  registeredOpencodeStores,
  rememberOpencodeStore,
  setOpencodeStoreHost,
  resolveOpencodeSessionCwd,
  sessionExistsInOpencodeDb,
  unregisterOpencodeStore,
} from "./opencodeStorage.js";
import { collectOpencodeProfileInventory, resetOpencodeProfileInventoryForTests } from "./opencodeProfileInventory.js";
import { opencodeProfileDbPath, reconcileOpencodeProfileStores, stopOpencodeProfileStores } from "./opencodeProfileStores.js";
import { matchStartedConversation } from "./sessionProcessMatcher.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import type { TranscriptDirEvent } from "./transcriptDirWatcher.js";

let root: string;
let previousDir: string | undefined;
let previousHome: string | undefined;
const watchers: OpencodeStorageWatcher[] = [];

beforeEach(() => {
  previousDir = process.env.CODECAST_DIR;
  previousHome = process.env.HOME;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-stores-"));
  pointCodecastDir(path.join(root, "codecast"));
  process.env.HOME = path.join(root, "home");
  resetOpencodeProfileInventoryForTests();
});

afterEach(() => {
  stopOpencodeProfileStores();
  setOpencodeStoreHost(null);
  rememberOpencodeProfileIds([]);
  for (const w of watchers.splice(0)) w.stop();
  for (const [dbPath] of registeredOpencodeStores()) unregisterOpencodeStore(dbPath);
  if (previousDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = previousDir;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  fs.rmSync(root, { recursive: true, force: true });
});

const machineDb = (): string => path.join(root, "home", ".local", "share", "opencode", "opencode.db");

function createSchema(db: Database): void {
  db.run(
    "CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, agent TEXT, directory TEXT, title TEXT, version TEXT, slug TEXT, time_created INTEGER, time_updated INTEGER);" +
      "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);" +
      "CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);",
  );
}

/** A store with one session holding one user message. */
function seed(file: string, sessionId: string, directory: string, t = 1000): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  if (!db.query("SELECT name FROM sqlite_master WHERE name = 'session'").get()) createSchema(db);
  db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?,?,?,?,?)").run(sessionId, directory, "t", t, t);
  db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?)")
    .run(`msg_${sessionId}`, sessionId, t, t, JSON.stringify({ role: "user", time: { created: t } }));
  db.close();
}

/** The profile's directory, with the data/opencode dir a login leaves. */
function profileDir(id: string): string {
  const dir = path.join(root, "codecast", "opencode-profiles", id);
  fs.mkdirSync(path.join(dir, "data", "opencode"), { recursive: true });
  return dir;
}

/** What the daemon does with a watcher: start it, and hear its events. */
function track(heard: Array<{ store: string; event: TranscriptDirEvent }>, errors: Error[] = []) {
  return (watcher: OpencodeStorageWatcher): void => {
    const store = (watcher as unknown as { dbPath: string }).dbPath;
    watchers.push(watcher);
    watcher.on("session", (event) => heard.push({ store, event }));
    watcher.on("error", (error) => errors.push(error));
    watcher.start();
  };
}

const hostOf = (register: (watcher: OpencodeStorageWatcher) => void, log: (line: string) => void = () => {}) => ({ register, log });

describe("opencodeDbPath with no profile", () => {
  test("is the machine store for every question, as it always was", () => {
    expect(opencodeDbPath()).toBe(machineDb());
    expect(opencodeDbPath("ses_anything")).toBe(machineDb());
    expect(opencodeStoreProfileId("ses_anything")).toBeNull();
    expect(registeredOpencodeStores()).toEqual([]);
  });

  test("sessionExistsInOpencodeDb opens the machine store alone", () => {
    seed(machineDb(), "ses_machine", "/repo");
    expect(sessionExistsInOpencodeDb("ses_machine")).toBe(true);
    expect(sessionExistsInOpencodeDb("ses_missing")).toBe(false);
  });
});

describe("the store registry", () => {
  test("answers per store, and remembers where a session was seen", () => {
    const work = opencodeProfileDbPath("work");
    registerOpencodeStore(work, "work");
    expect(opencodeDbPath("ses_p")).toBe(machineDb()); // not seen yet: the machine store
    rememberOpencodeStore("ses_p", work);
    expect(opencodeDbPath("ses_p")).toBe(work);
    expect(opencodeStoreProfileId("ses_p")).toBe("work");
    expect(opencodeDbPath("ses_m")).toBe(machineDb());
    expect(opencodeStoreProfileId("ses_m")).toBeNull();
    expect(opencodeDbPath()).toBe(machineDb());
  });

  test("a session is only remembered in a registered store", () => {
    rememberOpencodeStore("ses_p", opencodeProfileDbPath("work"));
    expect(opencodeDbPath("ses_p")).toBe(machineDb());
  });

  test("unregistering a store forgets it and its sessions", () => {
    const work = opencodeProfileDbPath("work");
    registerOpencodeStore(work, "work");
    rememberOpencodeStore("ses_p", work);
    unregisterOpencodeStore(work);
    expect(opencodeDbPath("ses_p")).toBe(machineDb());
    expect(opencodeStoreProfileId("ses_p")).toBeNull();
    expect(registeredOpencodeStores()).toEqual([]);
    // A store registered again under that path starts with nothing remembered.
    registerOpencodeStore(work, "work");
    expect(opencodeDbPath("ses_p")).toBe(machineDb());
  });

  test("reads of a session ask its own store: existence, cwd and assembly", () => {
    seed(machineDb(), "ses_machine", "/machine-cwd");
    const work = opencodeProfileDbPath("work");
    seed(work, "ses_work", "/work-cwd");
    registerOpencodeStore(work, "work");
    // Not seen by a watcher yet: the probe finds it in the profile store and remembers it.
    expect(sessionExistsInOpencodeDb("ses_work")).toBe(true);
    expect(opencodeDbPath("ses_work")).toBe(work);
    expect(resolveOpencodeSessionCwd("ses_work")).toBe("/work-cwd");
    expect(assembleOpencodeSession("ses_work")).not.toBeNull();
    // The machine store's session is untouched by the profile store.
    expect(sessionExistsInOpencodeDb("ses_machine")).toBe(true);
    expect(opencodeDbPath("ses_machine")).toBe(machineDb());
    expect(resolveOpencodeSessionCwd("ses_machine")).toBe("/machine-cwd");
    // Neither store holds it.
    expect(sessionExistsInOpencodeDb("ses_nowhere")).toBe(false);
  });
});

describe("one watcher per profile store", () => {
  test("a profile's session syncs through its own watcher and a machine session is unchanged", async () => {
    seed(machineDb(), "ses_machine", "/machine-cwd");
    profileDir("work");
    seed(opencodeProfileDbPath("work"), "ses_work", "/work-cwd");
    const heard: Array<{ store: string; event: TranscriptDirEvent }> = [];
    const machine = new OpencodeStorageWatcher(machineDb(), 20);
    track(heard)(machine);

    reconcileOpencodeProfileStores(["work"], hostOf(track(heard)));
    await pollUntil(() => heard.length >= 2, "both stores' sessions heard");

    const bySession = Object.fromEntries(heard.map((h) => [h.event.sessionId, h.store]));
    expect(bySession).toEqual({ ses_machine: machineDb(), ses_work: opencodeProfileDbPath("work") });
    // Each event names the store that fired it, so a pass never has to guess from the memo.
    for (const { store, event } of heard) expect(event.store).toBe(store);
    // The profile watcher named the store before its event reached the pass, so the pass reads the right one.
    expect(opencodeDbPath("ses_work")).toBe(opencodeProfileDbPath("work"));
    expect(opencodeStoreProfileId("ses_work")).toBe("work");
    expect(opencodeDbPath("ses_machine")).toBe(machineDb());
    expect(opencodeStoreProfileId("ses_machine")).toBeNull();
  });

  test("the store is registered before the pass can run, and a second reconcile starts nothing", async () => {
    profileDir("work");
    seed(opencodeProfileDbPath("work"), "ses_work", "/work-cwd");
    let started = 0;
    const heard: Array<{ store: string; event: TranscriptDirEvent }> = [];
    const register = (w: OpencodeStorageWatcher) => { started++; track(heard)(w); };
    reconcileOpencodeProfileStores(["work"], hostOf(register));
    reconcileOpencodeProfileStores(["work"], hostOf(register));
    expect(started).toBe(1);
    expect(registeredOpencodeStores()).toEqual([[opencodeProfileDbPath("work"), "work"]]);
    await pollUntil(() => heard.length >= 1, "the profile session heard");
    expect(opencodeDbPath("ses_work")).toBe(opencodeProfileDbPath("work"));
  });

  test("a profile that goes stops its watcher and leaves the registry", async () => {
    profileDir("work");
    seed(opencodeProfileDbPath("work"), "ses_one", "/work-cwd");
    const heard: Array<{ store: string; event: TranscriptDirEvent }> = [];
    let stops = 0;
    reconcileOpencodeProfileStores(["work"], hostOf((watcher) => {
      const stop = watcher.stop.bind(watcher);
      watcher.stop = () => { stops++; stop(); };
      track(heard)(watcher);
    }));
    await pollUntil(() => heard.length >= 1, "first session heard");

    reconcileOpencodeProfileStores([], hostOf(() => { throw new Error("nothing to start"); }));
    expect(stops).toBe(1);
    expect(registeredOpencodeStores()).toEqual([]);
    expect(opencodeDbPath("ses_one")).toBe(machineDb());
  });

  test("a stopped profile watcher leaves the daemon's watcher list, and the next one is a fresh entry", () => {
    profileDir("work");
    const list: unknown[] = [];
    const register = (watcher: OpencodeStorageWatcher) => {
      list.push(watcher);
      watchers.push(watcher);
      return () => { list.splice(list.indexOf(watcher), 1); };
    };
    reconcileOpencodeProfileStores(["work"], hostOf(register));
    expect(list).toHaveLength(1);
    reconcileOpencodeProfileStores([], hostOf(register));
    expect(list).toHaveLength(0);
    reconcileOpencodeProfileStores(["work"], hostOf(register));
    reconcileOpencodeProfileStores([], hostOf(register));
    expect(list).toHaveLength(0);
  });

  test("a profile that is added later is picked up beside the ones already running", async () => {
    profileDir("work");
    seed(opencodeProfileDbPath("work"), "ses_work", "/work-cwd");
    const heard: Array<{ store: string; event: TranscriptDirEvent }> = [];
    reconcileOpencodeProfileStores(["work"], hostOf(track(heard)));
    profileDir("home");
    seed(opencodeProfileDbPath("home"), "ses_home", "/home-cwd");
    reconcileOpencodeProfileStores(["work", "home"], hostOf(track(heard)));
    await pollUntil(() => heard.length >= 2, "both profiles' sessions heard");
    expect(opencodeStoreProfileId("ses_work")).toBe("work");
    expect(opencodeStoreProfileId("ses_home")).toBe("home");
  });
});

describe("a profile store that cannot be read", () => {
  test("logs one path-free error and leaves the machine and the other profiles syncing", async () => {
    seed(machineDb(), "ses_machine", "/machine-cwd");
    profileDir("broken");
    fs.writeFileSync(opencodeProfileDbPath("broken"), "this is not a sqlite database ".repeat(200));
    profileDir("work");
    seed(opencodeProfileDbPath("work"), "ses_work", "/work-cwd");
    const heard: Array<{ store: string; event: TranscriptDirEvent }> = [];
    const errors: Error[] = [];
    track(heard, errors)(new OpencodeStorageWatcher(machineDb(), 20));
    reconcileOpencodeProfileStores(["broken", "work"], hostOf(track(heard, errors)));

    await pollUntil(() => heard.length >= 2 && errors.length >= 1, "the healthy stores heard and the broken one reported");
    expect(heard.map((h) => h.event.sessionId).sort()).toEqual(["ses_machine", "ses_work"]);
    for (const error of errors) {
      expect(error.message).toBe('opencode profile "broken" session store could not be read');
      expect(error.message).not.toContain(root);
      expect(error.message).not.toContain("opencode-profiles");
      expect(error.cause).toBeUndefined();
    }
  });

  test("a profile whose store cannot be set up is logged by id and does not stop the others", () => {
    profileDir("work");
    const lines: string[] = [];
    let n = 0;
    reconcileOpencodeProfileStores(["work", "home"], hostOf(() => { if (n++ === 0) throw new Error(`boom ${root}`); }, (line) => lines.push(line)));
    expect(lines).toEqual(['OpenCode profile "work" store could not be watched']);
    expect(registeredOpencodeStores()).toEqual([[opencodeProfileDbPath("home"), "home"]]);
    expect(lines.join("\n")).not.toContain(root);
  });
});

describe("the inventory starts and stops the stores", () => {
  test("a collection that finds a profile starts its watcher on the daemon's host, and a collection without it stops it", async () => {
    const heard: Array<{ store: string; event: TranscriptDirEvent }> = [];
    setOpencodeStoreHost(hostOf(track(heard)));
    profileDir("work");
    seed(opencodeProfileDbPath("work"), "ses_work", "/work-cwd");
    await collectOpencodeProfileInventory();
    expect(registeredOpencodeStores()).toEqual([[opencodeProfileDbPath("work"), "work"]]);
    await pollUntil(() => heard.length >= 1, "the profile session heard");
    fs.rmSync(path.join(root, "codecast", "opencode-profiles"), { recursive: true });
    await collectOpencodeProfileInventory();
    expect(registeredOpencodeStores()).toEqual([]);
  });

  test("a host set after the first collection starts the profiles that collection found", async () => {
    profileDir("work");
    seed(opencodeProfileDbPath("work"), "ses_work", "/work-cwd");
    // The daemon's first heartbeat collects before its watchers are wired: no host yet.
    const inventory = await collectOpencodeProfileInventory();
    expect(inventory.profiles.map((p) => p.id)).toEqual(["work"]);
    expect(registeredOpencodeStores()).toEqual([]);
    const heard: Array<{ store: string; event: TranscriptDirEvent }> = [];
    setOpencodeStoreHost(hostOf(track(heard)));
    await pollUntil(() => heard.length >= 1, "the profile session heard without another collection");
    expect(registeredOpencodeStores()).toEqual([[opencodeProfileDbPath("work"), "work"]]);
  });

  test("a machine with no profile starts nothing", async () => {
    let registered = 0;
    setOpencodeStoreHost(hostOf(() => { registered++; }));
    await collectOpencodeProfileInventory();
    await collectOpencodeProfileInventory();
    expect(registered).toBe(0);
    expect(registeredOpencodeStores()).toEqual([]);
  });

  test("a process that is not the daemon has no host, so a profile is reported but never watched", async () => {
    profileDir("work");
    const inventory = await collectOpencodeProfileInventory();
    expect(inventory.profiles.map((p) => p.id)).toEqual(["work"]);
    expect(registeredOpencodeStores()).toEqual([]);
  });

  test("a profile with no data dir is not a profile: no watcher for it", async () => {
    let registered = 0;
    setOpencodeStoreHost(hostOf(() => { registered++; }));
    fs.mkdirSync(path.join(root, "codecast", "opencode-profiles", "empty"), { recursive: true });
    await collectOpencodeProfileInventory();
    expect(registered).toBe(0);
  });
});

describe("binding a fresh pane to its conversation by cwd", () => {
  type Launch = { tmuxSession: string; projectPath: string; startedAt: number; opencodeProfile?: string };
  const launches: Array<[string, Launch]> = [
    ["machine-call", { tmuxSession: "machine-pane", projectPath: "/repo", startedAt: 1000 }],
    ["work-call", { tmuxSession: "work-pane", projectPath: "/repo", startedAt: 1000, opencodeProfile: "work" }],
  ];
  // What the daemon does: the launches of the session's own store, then the cwd match.
  const bind = (storeProfile: string | null) => matchStartedConversation(
    launches.filter(([, launch]) => launchedInOpencodeStore(launch, storeProfile)),
    { tmuxSessionName: null, projectPath: "/repo", now: 1001 },
  );

  test("a profile's store binds the profile's launch and the machine's store binds the machine's, in one cwd", () => {
    expect(bind("work")).toBe("work-call");
    expect(bind(null)).toBe("machine-call");
    expect(bind("other")).toBeNull();
  });

  test("without the rule two launches in one cwd are ambiguous and neither is bound", () => {
    expect(matchStartedConversation(launches, { tmuxSessionName: null, projectPath: "/repo", now: 1001 })).toBeNull();
  });

  test("a launch with no profile field is the machine's", () => {
    expect(launchedInOpencodeStore({}, null)).toBe(true);
    expect(launchedInOpencodeStore({}, "work")).toBe(false);
    expect(launchedInOpencodeStore({ opencodeProfile: "work" }, null)).toBe(false);
  });
});

describe("the daemon wiring", () => {
  const daemon = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");

  test("the pass and the retry owner ask for the session's own store", () => {
    // The store the watcher heard it in wins; the memo answers only a read with no event.
    expect(daemon).toContain("runTranscriptPass(args[0], args[9] ?? opencodeDbPath(args[0]),");
    expect(daemon).toContain("const db = store ?? opencodeDbPath(sessionId);");
    expect(daemon).toContain('file:db,sessionId,offset:0');
    expect(daemon).toContain('label === "OpenCode" ? event.store ?? opencodeDbPath(event.sessionId) :');
    expect(daemon).toContain("titleCache, updateState, event.store);");
    expect(daemon).not.toMatch(/opencodeDbPath\(\)/);
  });

  test("a cwd bind to a started launch names the profile of the store the session came from", () => {
    expect(daemon).toContain('entry.agentType === "opencode" && launchedInOpencodeStore(entry, opencodeStoreProfileId(sessionId, db))');
  });

  test("the daemon is the host that wires a profile watcher to the same pass as the machine's", () => {
    expect(daemon).toContain('setOpencodeStoreHost({ register: (w) => registerJsonlDirWatcher(w, "OpenCode", opencodePass), log });');
    expect(daemon).toContain('registerJsonlDirWatcher(new OpencodeStorageWatcher(), "OpenCode", opencodePass);');
  });

  test("the profile stores are loaded only when the inventory finds a profile", () => {
    expect(daemon).not.toMatch(/^import .*opencodeProfileStores/m);
    expect(daemon).not.toContain("opencodeProfileStores.js");
    expect(daemon.match(/opencodeProfileInventory\.js/g)).toHaveLength(1);
  });
});

describe("resuming a profile's session", () => {
  test("is refused with the profile named, and a machine session or an unknown id is not", () => {
    seed(machineDb(), "ses_machine", "/machine-cwd");
    const work = opencodeProfileDbPath("work");
    seed(work, "ses_work", "/work-cwd");
    registerOpencodeStore(work, "work");
    expect(sessionExistsInOpencodeDb("ses_work")).toBe(true); // the daemon's own existence check finds and remembers it
    expect(opencodeProfileResumeRefusal("ses_work")).toBe('this session runs under OpenCode profile "work", and resuming it comes with launch support');
    expect(opencodeProfileResumeRefusal("ses_machine")).toBeNull();
    expect(opencodeProfileResumeRefusal("ses_nowhere")).toBeNull();
  });

  test("is not refused when the machine store holds the id too, as a profile seeded with its copy does", () => {
    seed(machineDb(), "ses_copied", "/machine-cwd");
    const work = opencodeProfileDbPath("work");
    seed(work, "ses_copied", "/machine-cwd");
    seed(work, "ses_only_work", "/work-cwd");
    registerOpencodeStore(work, "work");
    rememberOpencodeStore("ses_copied", work); // the profile watcher's first poll mapped the id to its store
    rememberOpencodeStore("ses_only_work", work);
    expect(opencodeStoreProfileId("ses_copied")).toBe("work");
    expect(opencodeProfileResumeRefusal("ses_copied")).toBeNull();
    expect(opencodeProfileResumeRefusal("ses_only_work")).toContain('profile "work"');
  });

  test("the daemon refuses before it rebuilds or starts anything", () => {
    const daemon = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
    const at = daemon.indexOf("const profileRefusal = storeOwnedResumeType");
    expect(at).toBeGreaterThan(daemon.indexOf("const storeLacksSession ="));
    expect(daemon.slice(at, at + 420)).toMatch(/if \(profileRefusal\) \{[\s\S]*return false;/);
    expect(at).toBeLessThan(daemon.indexOf("not found locally, reconstituting from codecast"));
  });
});

describe("a session id that misses", () => {
  test("opens the profile stores once while nothing moves, and again after a store changes", () => {
    seed(machineDb(), "ses_machine", "/machine-cwd");
    const work = opencodeProfileDbPath("work");
    seed(work, "ses_other", "/work-cwd");
    registerOpencodeStore(work, "work");
    const opened: string[] = [];
    const realOpen = Database.prototype.query;
    // Counted through the probe's own read: every open of a store runs one SELECT 1 FROM session.
    Database.prototype.query = function (this: Database, sql: string) {
      if (sql.startsWith("SELECT 1 FROM session")) opened.push(sql);
      return realOpen.call(this, sql) as never;
    } as typeof Database.prototype.query;
    try {
      expect(sessionExistsInOpencodeDb("ses_gone")).toBe(false);
      const first = opened.length;
      expect(first).toBe(2); // the machine store, then the profile's
      expect(sessionExistsInOpencodeDb("ses_gone")).toBe(false);
      expect(sessionExistsInOpencodeDb("ses_gone")).toBe(false);
      expect(opened.length).toBe(first + 2); // two repeats, each opening only the machine store
      // A write to a profile store changes its mtime: the session may be there now.
      seed(work, "ses_gone", "/work-cwd", 2000);
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(work, future, future);
      expect(sessionExistsInOpencodeDb("ses_gone")).toBe(true);
    } finally {
      Database.prototype.query = realOpen;
    }
  });
});

test("log lines from the module carry the profile id and never a path", () => {
  profileDir("work");
  const lines: string[] = [];
  reconcileOpencodeProfileStores(["work"], hostOf(() => {}, (line) => lines.push(line)));
  reconcileOpencodeProfileStores([], hostOf(() => {}, (line) => lines.push(line)));
  expect(lines).toEqual(['OpenCode profile "work" store no longer watched']);
});
