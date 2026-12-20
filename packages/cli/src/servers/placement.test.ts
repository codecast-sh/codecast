// Where a session may run once it is placed. A folder a command reads or writes is
// the sending server's whatever session it names. The folder a session is placed in
// is decided by the rules only for a session not placed yet: a pinned one keeps the
// folder it lives in (stored with its pin, or its transcript's cwd) and no other
// server's. Paths are checked as written and where this machine puts them, and a
// folder the daemon resolves after admission (a mapped path, a clone, a convention,
// a regenerated checkout, a workflow run, a scheduled task) goes through the rules
// again before anything is launched in it.

import { describe, expect, test } from "bun:test";
import type { Config } from "../config/types.js";
import { serversHarness, ME } from "../test-helpers/serversHarness.js";
import { admitCommands, launchRefusal, placeRefusal, routedSync, startError, defaultOwnsRun } from "./boot.js";
import { commandRefusal, type LaneCommand } from "./lanes.js";
import { recordedFor, recordedFolders, resolvedFolderRefusal } from "./place.js";
import { namedBy, paneTargets } from "./attribute.js";

const h = serversHarness("servers-placement-");
const S_WORK = "aaaaaaaa-0000-4000-8000-000000000001";
const S_ME = "cccccccc-0000-4000-8000-000000000003";
const S_NEW = "dddddddd-0000-4000-8000-000000000004";
const DEFAULT_CONFIG = { convex_url: "https://me.convex.cloud", auth_token: ME.token, user_id: ME.user } as Config;
const HOME = "/home/x";

const cmd = (command: string, args: object = {}, id = `${command}-1`): LaneCommand => ({ id, command, args: JSON.stringify(args) });

/** Work at /w, lab at /l, and client B's folder under home (another machine's /Users/m/clientB lands there). */
function boot() {
  h.boot(h.store({ rules: [{ path_prefix: "/w", server: "work" }, { path_prefix: "/l", server: "lab" }, { path_prefix: `${HOME}/clientB`, server: "work" }] }));
  const routed = routedSync()!;
  routed.ledger.pin(S_WORK, "conv-w", "work");
  routed.ledger.pin(S_ME, "conv-me", "default");
  return routed;
}
const deps = (routed: ReturnType<typeof boot>) => ({ routed, rules: () => routed.rules(), home: () => HOME });
const refusal = (routed: ReturnType<typeof boot>, server: string, command: string, args: object, recorded?: string[]) => commandRefusal(deps(routed), server, cmd(command, args), undefined, recorded);

describe("the folder a pinned session is placed in", () => {
  test("a lane's resume of its own conversation in the default's folder is refused, and in the folder it was placed in is not", () => {
    const routed = boot();
    const resume = { conversation_id: "conv-w", session_id: S_WORK, project_path: "/elsewhere/app" };
    expect(refusal(routed, "work", "resume_session", resume)).toContain("/elsewhere/app is set to the default server");
    expect(refusal(routed, "work", "resume_session", resume, ["/elsewhere/app"])).toBeNull();
    expect(refusal(routed, "work", "resume_session", { ...resume, project_path: "/w/app" })).toBeNull();
    // A recorded folder is the one folder, not a pass for every other.
    expect(refusal(routed, "work", "resume_session", { ...resume, project_path: "/elsewhere/other" }, ["/elsewhere/app"])).toContain("is set to the default server");
  });

  test("a default session's backend switch and resume are held to the folder it lives in, and a start the default sent is stored with its pin", () => {
    const routed = boot();
    for (const command of ["resume_session", "switch_claude_backend", "fork_session"]) {
      const args = { conversation_id: "conv-me", session_id: S_ME, project_path: "/w/app" };
      expect(refusal(routed, "default", command, args), command).toContain("/w/app is set to server work");
      expect(refusal(routed, "default", command, args, ["/w/app"]), command).toBeNull();
    }
  });

  test("a lane cannot resume or switch a session nobody pinned that lives in a folder the default owns, whatever folder the command names", async () => {
    const routed = boot();
    h.transcript(S_NEW, "/elsewhere/app");
    for (const command of ["resume_session", "switch_claude_backend", "fork_session", "start_session"]) {
      const c = cmd(command, { conversation_id: "conv-new", session_id: S_NEW, project_path: "/w/proj" });
      const recorded = await recordedFor(routed.ledger, c, h.home);
      expect(recorded, command).toEqual(["/elsewhere/app"]);
      expect(commandRefusal(deps(routed), "work", c, undefined, recorded), command).toContain("/elsewhere/app is set to the default server");
      expect(routed.ledger.serverOfSession(S_NEW), command).toBeUndefined();
    }
    // A session that lives in the lane's own folder is resumed there, and a new session has no transcript to object.
    h.transcript("eeeeeeee-0000-4000-8000-000000000005", "/w/old");
    const own = cmd("resume_session", { conversation_id: "conv-old", session_id: "eeeeeeee-0000-4000-8000-000000000005", project_path: "/w/proj" });
    expect(commandRefusal(deps(routed), "work", own, undefined, await recordedFor(routed.ledger, own, h.home))).toBeNull();
    const fresh = cmd("start_session", { conversation_id: "conv-fresh", session_id: "ffffffff-0000-4000-8000-000000000006", project_path: "/w/proj" });
    expect(commandRefusal(deps(routed), "work", fresh, undefined, await recordedFor(routed.ledger, fresh, h.home))).toBeNull();
  });

  test("the recorded folder of a session is the one its pin stored, else its transcript's cwd, else none", async () => {
    const routed = boot();
    routed.ledger.pin(S_NEW, "conv-new", "default", "/Users/m/proj");
    expect(await recordedFolders(routed.ledger, [S_NEW], h.home)).toEqual(["/Users/m/proj"]);
    h.transcript("eeeeeeee-0000-4000-8000-000000000005", "/w/old");
    expect(await recordedFolders(routed.ledger, ["eeeeeeee-0000-4000-8000-000000000005"], h.home)).toEqual(["/w/old"]);
    expect(await recordedFolders(routed.ledger, ["ffffffff-0000-4000-8000-000000000006"], h.home)).toEqual([]);
    // Only the commands that read it look.
    expect(await recordedFor(routed.ledger, cmd("kill_session", { session_id: S_NEW }), h.home)).toEqual([]);
    expect(await recordedFor(routed.ledger, cmd("resume_session", { session_id: S_NEW }), h.home)).toEqual(["/Users/m/proj"]);
  });

  test("a stored folder survives a restart of the ledger", () => {
    const routed = boot();
    routed.ledger.pin("99999999-0000-4000-8000-000000000009", "conv-9", "default", "/elsewhere/nine");
    const again = new (routed.ledger.constructor as any)(`${h.dir}/session-servers.jsonl`);
    expect(again.folderOf("conv-9")).toBe("/elsewhere/nine");
    expect(again.folderOf("99999999-0000-4000-8000-000000000009")).toBe("/elsewhere/nine");
  });
});

describe("a path as this machine will use it", () => {
  test("export_folder of another machine's folder is checked where it lands under this home", () => {
    const routed = boot();
    expect(refusal(routed, "default", "export_folder", { path: "/Users/m/clientB" })).toContain(`${HOME}/clientB is set to server work`);
    expect(refusal(routed, "default", "export_folder", { path: "/home/m/clientB/app" })).toContain(`${HOME}/clientB/app is set to server work`);
    expect(refusal(routed, "default", "export_folder", { path: "/Users/m/clientA" })).toBeNull();
  });

  test("a start in another machine's folder that lands in a ruled one is refused before it is pinned", async () => {
    // The daemon's own home is HOME for the test, so the rule sits under it.
    h.boot(h.store({ rules: [{ path_prefix: `${h.home}/clientB`, server: "work" }] }));
    const routed = routedSync()!;
    const logs: string[] = [];
    const out = await admitCommands([cmd("start_session", { conversation_id: "conv-x", session_id: S_NEW, project_path: "/Users/m/clientB" })], DEFAULT_CONFIG, (l) => logs.push(l), async () => []);
    expect(out).toEqual([]);
    expect(logs[0]).toContain(`${h.home}/clientB is set to server work`);
    expect(routed.ledger.serverOfConversation("conv-x")).toBeUndefined();
    expect((await admitCommands([cmd("start_session", { conversation_id: "conv-y", project_path: "/Users/m/clientA" }, "ok")], DEFAULT_CONFIG, () => {}, async () => [])).map((c) => c.id)).toEqual(["ok"]);
  });

  test("a folder the daemon resolved after admission is checked against the rules for the conversation's server", async () => {
    const routed = boot();
    const base = { ledger: routed.ledger, rules: routed.rules(), held: false, heldAll: false, problem: undefined, home: HOME };
    // The start admitted for the default (/Users/m/clientA), then placed by the daemon's own resolution in client B's checkout.
    routed.ledger.pin(S_NEW, "conv-new", "default", "/Users/m/clientA");
    expect(await resolvedFolderRefusal(base, "conv-new", `${HOME}/clientB/app`, "start_session")).toContain(`${HOME}/clientB/app is set to server work`);
    expect(await resolvedFolderRefusal(base, "conv-new", `${HOME}/clientA`, "start_session")).toBeNull();
    // A conversation nobody pinned belongs to the default.
    expect(await resolvedFolderRefusal(base, "conv-unpinned", `${HOME}/clientB/app`, "resume_session")).toContain("set to server work");
    expect(await resolvedFolderRefusal(base, "conv-unpinned", "/elsewhere", "resume_session")).toBeNull();
    // The folder the session lives in is its own whatever the rules say now.
    expect(await resolvedFolderRefusal(base, "conv-new", `${HOME}/clientA`, "resume_session")).toBeNull();
    routed.ledger.pin(undefined, "conv-b", "work", "/Users/m/clientB");
    expect(await resolvedFolderRefusal(base, "conv-b", `${HOME}/clientB`, "resume_session")).toBeNull();
    expect(await resolvedFolderRefusal(base, "conv-b", "/elsewhere/x", "resume_session")).toContain("is set to the default server");
  });

  test("the daemon's resolved folder goes through the router's live rules, and a start shows the rules' own words", async () => {
    boot();
    const logs: string[] = [];
    const why = await placeRefusal("conv-fresh", `${HOME}/clientB/app`, "resume_session", (l) => logs.push(l));
    expect(why).toContain("set to server work");
    expect(logs[0]).toContain("[SERVERS] resume_session");
    expect(await placeRefusal("conv-fresh", "/elsewhere/app", "resume_session", () => {})).toBeNull();
    // A start refused by the rules says so; a sync-scope refusal stays the sync scope's.
    const started = await launchRefusal("conv-fresh", `${HOME}/clientB/app`, () => {}, null);
    expect(started).toBeTruthy();
    expect(startError(started!, "scope text")).toContain("set to server work");
    expect(await launchRefusal("conv-fresh", `${HOME}/clientB/app`, () => {}, "excluded path")).toBe("excluded path");
    expect(startError("excluded path", "scope text")).toBe("scope text");
    expect(await launchRefusal("conv-fresh", "/elsewhere/app", () => {}, null)).toBeNull();
  });

  test("nothing is refused on a machine with no extra server", async () => {
    h.boot(null);
    expect(await placeRefusal("conv", "/w/app", "resume_session", () => {})).toBeNull();
  });
});

describe("what the server hands out after admission", () => {
  test("a workflow run in another server's folder or session is not the default's to launch", () => {
    boot();
    expect(defaultOwnsRun(undefined, "/w/app")).toBe(false);
    expect(defaultOwnsRun(S_WORK, "/elsewhere")).toBe(false);
    expect(defaultOwnsRun(S_ME, "/elsewhere")).toBe(true);
    expect(defaultOwnsRun(undefined, undefined)).toBe(true);
  });

  test("due tasks that would run in another server's folder or conversation never reach the scheduler", async () => {
    const svc = boot_(h);
    h.answers = (_origin, path) => (path === "agentTasks:getDueTasks"
      ? [{ _id: "t-home", project_path: "/elsewhere/a" }, { _id: "t-work", project_path: "/w/app" }, { _id: "t-none" }, { _id: "t-conv", originating_conversation_id: "conv-w" }, { _id: "t-me", originating_conversation_id: "conv-me", project_path: "/elsewhere/b" }]
      : null);
    const due = await svc.getDueTasks(10);
    expect(due.map((t: any) => t._id)).toEqual(["t-home", "t-none", "t-me"]);
    expect(h.logs.filter((l) => l.includes("is not run: its folder or session belongs to another server")).length).toBe(2);
    await svc.getDueTasks(10);
    expect(h.logs.filter((l) => l.includes("is not run")).length).toBe(2);
  });

  test("the daemon runs each of those checks where it launches", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const source = fs.readFileSync(path.join(import.meta.dir, "..", "daemon.ts"), "utf8");
    expect(source).toContain('!(await import("./servers/boot.js")).defaultOwnsRun(run?.session_id, run?.project_path)');
    expect(source).toContain('placeRefusal(conversationId, local, "resume_session", log)');
    expect(source).toContain('placeRefusal(conversationId, dir, "resume_session", log)');
    expect(source.match(/\.launchRefusal\(conversationId, cwd, log, launchScopeRefusal\(cwd, activeConfig \?\? config\)\)/g)).toHaveLength(2);
    expect(source).toContain("(await import(\"./servers/boot.js\")).startError(scopeRefusal, excludedFolderStartError(");
  });
});

function boot_(harness: typeof h) {
  harness.boot(harness.store({ rules: [{ path_prefix: "/w", server: "work" }, { path_prefix: "/l", server: "lab" }] }), {});
  routedSync()!.ledger.pin(S_WORK, "conv-w", "work");
  routedSync()!.ledger.pin(S_ME, "conv-me", "default");
  return routedSync()!.asSyncService();
}

describe("a command's keys", () => {
  test("stream_browser's sim: key names the session it carries, so a default session is not refused for a key the ledger never knew", () => {
    const routed = boot();
    expect(refusal(routed, "default", "stream_browser", { key: `sim:${S_ME}`, session_uuid: S_ME })).toBeNull();
    expect(refusal(routed, "default", "stream_browser", { key: `sim:${S_ME}` })).toBeNull();
    expect(refusal(routed, "default", "stream_browser", { key: `sim:${S_WORK}`, session_uuid: S_ME })).toContain("syncs to server work");
    expect(refusal(routed, "default", "stream_browser", { key: `sim:${S_WORK}` })).toContain("syncs to server work");
    expect(paneTargets(cmd("stream_browser", { key: `sim:${S_ME}`, session_uuid: S_ME }), routed.ledger)).toEqual([]);
  });

  test("a key is looked up in tmux only when nothing else in the command attributes it", () => {
    const routed = boot();
    expect(paneTargets(cmd("stream_browser", { key: "browser-1", session_uuid: S_ME }), routed.ledger)).toEqual([]);
    expect(refusal(routed, "default", "stream_browser", { key: "browser-1", session_uuid: S_ME })).toBeNull();
    expect(refusal(routed, "default", "stream_browser", { key: "browser-1", session_uuid: S_WORK })).toContain("syncs to server work");
    expect(paneTargets(cmd("stream_browser", { key: "browser-1" }), routed.ledger)).toEqual(["browser-1"]);
    expect(refusal(routed, "default", "stream_browser", { key: "browser-1" })).toContain("cannot be matched to a session");
    // A key the ledger knows is still held to its owner beside another session.
    expect(refusal(routed, "default", "stream_browser", { key: S_WORK, session_uuid: S_ME })).toContain("syncs to server work");
    expect(namedBy(cmd("stream_browser", { key: `sim:${S_ME}` })).either).toEqual([]);
  });
});

describe("export_session", () => {
  const exportOf = (routed: ReturnType<typeof boot>, args: object, recorded: string[]) => refusal(routed, "default", "export_session", args, recorded);

  test("a session nobody pinned is exported only from a folder the default owns, by its transcript's cwd", async () => {
    const routed = boot();
    h.transcript(S_NEW, "/w/app");
    const recorded = await recordedFor(routed.ledger, cmd("export_session", { conversation_id: "conv-new", session_id: S_NEW }), h.home);
    expect(recorded).toEqual(["/w/app"]);
    expect(exportOf(routed, { conversation_id: "conv-new", session_id: S_NEW }, recorded)).toContain("/w/app is set to server work");
    expect(exportOf(routed, { conversation_id: "conv-new", session_id: S_NEW }, ["/elsewhere/app"])).toBeNull();
    // No transcript here, nothing to read: it is not refused for a folder it cannot be said to have.
    expect(exportOf(routed, { conversation_id: "conv-new", session_id: S_NEW }, [])).toBeNull();
  });

  test("a session the default pinned is its own, whatever folder its transcript names", () => {
    const routed = boot();
    expect(exportOf(routed, { conversation_id: "conv-me", session_id: S_ME }, ["/w/app"])).toBeNull();
  });
});
