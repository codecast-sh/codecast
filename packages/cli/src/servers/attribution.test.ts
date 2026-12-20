// A command is run only for the server that owns everything it names: the
// session and conversation it is about, the parent session it forks from, the
// folder it reads or runs in, the pane it types into. One test group per kind of
// thing a command can name, each with the case a server must not reach and the
// case it must. Real router and ledger over the recording HTTP layer; the pane
// lookup is the one injected piece (tmux is not run).

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import type { Config } from "../config/types.js";
import { serversHarness, ME, WORK } from "../test-helpers/serversHarness.js";
import { admitCommands, routedSync } from "./boot.js";
import { COMMAND_ARGS, namedBy, paneTargets, type PaneFacts } from "./attribute.js";
import { commandRefusal, LANE_COMMANDS, type LaneCommand } from "./lanes.js";
import { serversPath } from "./store.js";
import * as path from "node:path";

const h = serversHarness("servers-attribution-");

const S_WORK = "aaaaaaaa-0000-4000-8000-000000000001";
const S_LAB = "bbbbbbbb-0000-4000-8000-000000000002";
const S_ME = "cccccccc-0000-4000-8000-000000000003";
const S_NEW = "dddddddd-0000-4000-8000-000000000004";
const DEFAULT_CONFIG = { convex_url: "https://me.convex.cloud", auth_token: ME.token, user_id: ME.user } as Config;

const cmd = (command: string, args: object = {}, id = `${command}-1`): LaneCommand => ({ id, command, args: JSON.stringify(args) });

/** A router with work at /w, lab at /l, and one session pinned to each server. */
function boot() {
  h.boot();
  const routed = routedSync()!;
  routed.ledger.pin(S_WORK, "conv-w", "work");
  routed.ledger.pin(S_LAB, "conv-l", "lab");
  routed.ledger.pin(S_ME, "conv-me", "default");
  return routed;
}
const deps = (routed: ReturnType<typeof boot>) => ({ routed, rules: () => routed.rules(), home: () => "/home/x" });
const refusal = (routed: ReturnType<typeof boot>, server: string, command: string, args: object, panes?: Map<string, PaneFacts[]>) => commandRefusal(deps(routed), server, cmd(command, args), panes);

describe("a session id", () => {
  test("export_session names its session by session_id: the default may not upload another server's transcript", () => {
    const routed = boot();
    expect(refusal(routed, "default", "export_session", { conversation_id: "conv-unknown", session_id: S_WORK })).toContain("syncs to server work, not default");
    expect(refusal(routed, "default", "export_session", { conversation_id: "conv-me", session_id: S_ME })).toBeNull();
  });

  test("every command that names a session by session_id is held to its owner", () => {
    const routed = boot();
    for (const command of ["kill_session", "hibernate_session", "quiesce_session", "release_session", "move_to_device", "cloud_spawn", "rewind_files", "retire_on_live"]) {
      expect(refusal(routed, "default", command, { session_id: S_WORK }), command).toContain("one session, one server");
      expect(refusal(routed, "default", command, { session_id: S_ME }), command).toBeNull();
      if (LANE_COMMANDS.has(command)) expect(refusal(routed, "work", command, { session_id: S_ME }), command).toContain("syncs to the default server, not work");
      else expect(refusal(routed, "work", command, { session_id: S_WORK }), command).toContain("whole machine");
    }
  });

  test("a command that names a conversation and a session of different servers is refused", () => {
    const routed = boot();
    expect(refusal(routed, "default", "send_keys", { conversation_id: "conv-me", session_id: S_WORK })).toContain("syncs to server work");
    expect(refusal(routed, "work", "send_keys", { conversation_id: "conv-w", session_id: S_ME })).toContain("syncs to the default server");
  });

  test("a fleet command (switch_account) is refused when any session it moves belongs to another server", () => {
    const routed = boot();
    const args = (conversation_ids: string[], session_ids: Record<string, string>, follow_ids: string[] = []) => ({ profile: "p", conversation_ids, session_ids, follow_ids, client_ids: {} });
    expect(refusal(routed, "default", "switch_account", args(["conv-me", "conv-w"], {}))).toContain("syncs to server work");
    expect(refusal(routed, "default", "switch_account", args(["conv-me"], { "conv-me": S_WORK }))).toContain("syncs to server work");
    expect(refusal(routed, "default", "switch_account", args(["conv-me"], {}, ["conv-l"]))).toContain("syncs to server lab");
    expect(refusal(routed, "default", "switch_account", args(["conv-me"], { "conv-me": S_ME }))).toBeNull();
  });

  test("a session nobody pinned is attributed to nobody, so it is not refused", () => {
    const routed = boot();
    expect(refusal(routed, "default", "kill_session", { session_id: S_NEW })).toBeNull();
  });
});

describe("a parent session (resume and fork)", () => {
  const lane = (routed: ReturnType<typeof boot>, args: object, command = "fork_session") => refusal(routed, "work", command, { project_path: "/w/app", ...args });

  test("a lane may not fork or resume from a session the default holds, whatever the folder says", () => {
    const routed = boot();
    expect(lane(routed, { conversation_id: "conv-new", session_id: S_NEW, parent_session_id: S_ME, fork_fast_path: true })).toContain("syncs to the default server, not work");
    expect(lane(routed, { conversation_id: "conv-new", session_id: S_NEW, parent_session_id: S_LAB })).toContain("syncs to server lab");
    expect(lane(routed, { conversation_id: "conv-new", session_id: S_NEW, parent_session_id: S_ME }, "resume_session")).toContain("syncs to the default server");
  });

  test("a lane may not resume a session id the default holds under a conversation nobody knows yet", () => {
    const routed = boot();
    expect(lane(routed, { conversation_id: "conv-new", session_id: S_ME }, "resume_session")).toContain("syncs to the default server, not work");
    expect(lane(routed, { conversation_id: "conv-new", session_id: S_ME }, "start_session")).toContain("syncs to the default server, not work");
  });

  test("the server's own parent and a new session are fine", () => {
    const routed = boot();
    expect(lane(routed, { conversation_id: "conv-new", session_id: S_NEW, parent_session_id: S_WORK })).toBeNull();
    expect(lane(routed, { conversation_id: "conv-new", session_id: S_NEW })).toBeNull();
  });

  test("the default may not fork from another server's session either", () => {
    const routed = boot();
    expect(refusal(routed, "default", "fork_session", { conversation_id: "conv-fork", session_id: S_NEW, parent_session_id: S_WORK, project_path: "/elsewhere" })).toContain("syncs to server work");
    expect(refusal(routed, "default", "fork_session", { conversation_id: "conv-fork", session_id: S_NEW, parent_session_id: S_ME, project_path: "/elsewhere" })).toBeNull();
  });

  test("a start's new session is pinned to the server that started it, so a later command for it is that server's alone", async () => {
    const routed = boot();
    const admitted = await admitCommands([cmd("fork_session", { conversation_id: "conv-fork", session_id: S_NEW, parent_session_id: S_ME, project_path: "/elsewhere" })], DEFAULT_CONFIG, () => {}, async () => []);
    expect(admitted).toHaveLength(1);
    expect(routed.ledger.serverOfSession(S_NEW)).toBe("default");
    expect(refusal(routed, "work", "kill_session", { session_id: S_NEW })).toContain("syncs to the default server");
  });
});

describe("a folder", () => {
  const rule = (routed: ReturnType<typeof boot>, command: string, args: object) => refusal(routed, "default", command, args);

  test("export_folder, run_cast and the config commands run only in folders the default owns", () => {
    const routed = boot();
    expect(rule(routed, "export_folder", { path: "/w/app" })).toContain("/w/app is set to server work");
    expect(rule(routed, "export_folder", { path: "/elsewhere/app" })).toBeNull();
    expect(rule(routed, "run_cast", { argv: ["status"], cwd: "/l/app" })).toContain("/l/app is set to server lab");
    expect(rule(routed, "run_cast", { argv: ["status"], cwd: "/elsewhere" })).toBeNull();
    expect(rule(routed, "run_cast", { argv: ["status"] })).toBeNull();
    expect(rule(routed, "config_list", { project_paths: ["/elsewhere/a", "/w/b"] })).toContain("/w/b is set to server work");
    expect(rule(routed, "config_read", { file_path: "/w/b/CLAUDE.md" })).toContain("server work");
    expect(rule(routed, "config_write", { file_path: "/w/b/CLAUDE.md", content: "x" })).toContain("server work");
    expect(rule(routed, "config_delete", { file_path: "/l/b/CLAUDE.md" })).toContain("server lab");
    expect(rule(routed, "config_create", { dir_path: "/w/b/.claude", filename: "x.md" })).toContain("server work");
  });

  test("the line and merge commands run only in folders the default owns, whoever's session they name", () => {
    const routed = boot();
    for (const [command, args] of [["line_profile_edit", { root: "/w/r" }], ["line_graph_edit", { root: "/w/r" }], ["line_try", { root: "/w/r", file: "g.cast" }], ["line_deploy", { root: "/w/r" }], ["line_fixloop", { roots: ["/elsewhere", "/w/r"] }], ["line_trial_reask", { project_path: "/w/r" }], ["run_reask", { project_path: "/w/r" }], ["org_template_bind", { dir: "/w/r" }]] as Array<[string, object]>) {
      expect(rule(routed, command, args), command).toContain("server work");
    }
    expect(rule(routed, "merge_back", { conversation_id: "conv-unknown", worktree_path: "/w/r", target_path: "/w/main" })).toContain("server work");
    // A pinned session does not turn the folder checks off: a merge reads and writes folders of its own, not only the session's.
    expect(rule(routed, "merge_back", { conversation_id: "conv-me", worktree_path: "/w/r", target_path: "/elsewhere/main" })).toContain("/w/r is set to server work");
    expect(rule(routed, "merge_back", { conversation_id: "conv-me", worktree_path: "/elsewhere/r", target_path: "/w/main" })).toContain("/w/main is set to server work");
    expect(rule(routed, "merge_back", { conversation_id: "conv-me", worktree_path: "/elsewhere/r", target_path: "/elsewhere/main" })).toBeNull();
    expect(rule(routed, "cloud_live_sync", { conversation_id: "conv-unknown", local_root: "/l/x" })).toContain("server lab");
    expect(rule(routed, "cloud_live_sync", { conversation_id: "conv-me", local_root: "/l/x" })).toContain("server lab");
  });

  test("a lane may not run a command that names a folder (they are the machine's), and its own starts still follow the rule", () => {
    const routed = boot();
    expect(refusal(routed, "work", "export_folder", { path: "/w/app" })).toContain("whole machine");
    expect(refusal(routed, "work", "start_session", { conversation_id: "conv-new", project_path: "/w/app" })).toBeNull();
    expect(refusal(routed, "work", "start_session", { conversation_id: "conv-new", project_path: "/l/app" })).toContain("/l/app is set to server lab");
  });

  test("with the rules unreadable, a command that names a folder is held, and one that names none is not", () => {
    const routed = boot();
    fs.writeFileSync(serversPath(h.dir), "{ not json");
    expect(rule(routed, "export_folder", { path: "/elsewhere/app" })).toContain("cannot be matched to a server");
    expect(rule(routed, "run_cast", { argv: ["status"], cwd: "/elsewhere" })).toContain("cannot be matched to a server");
    expect(rule(routed, "run_cast", { argv: ["status"] })).toBeNull();
    expect(rule(routed, "kill_session", { session_id: S_ME })).toBeNull();
    expect(rule(routed, "kill_session", { session_id: S_NEW })).toContain("is unknown");
  });
});

describe("a tmux pane", () => {
  const facts = (over: PaneFacts = {}): Map<string, PaneFacts[]> => new Map([["%1", [over]]]);

  test("stream_pane into a pane running another server's session is refused, by its session or its conversation", () => {
    const routed = boot();
    expect(refusal(routed, "default", "stream_pane", { target: "%1" }, facts({ sessionId: S_WORK }))).toContain("pane %1 runs a session that syncs to server work");
    expect(refusal(routed, "default", "stream_pane", { target: "%1" }, facts({ conversationId: "conv-l" }))).toContain("syncs to server lab");
    expect(refusal(routed, "default", "stream_pane", { target: "%1" }, facts({ sessionId: S_ME }))).toBeNull();
  });

  test("a pane with no session stamp is attributed by the folder it is in", () => {
    const routed = boot();
    expect(refusal(routed, "default", "stream_pane", { target: "%1" }, facts({ folder: "/w/app" }))).toContain("/w/app is set to server work");
    expect(refusal(routed, "default", "stream_pane", { target: "%1" }, facts({ folder: "/elsewhere" }))).toBeNull();
  });

  test("a pane tmux cannot name, or one asked about with no lookup at all, is refused rather than guessed", () => {
    const routed = boot();
    expect(refusal(routed, "default", "stream_pane", { target: "%9" }, new Map([["%9", []]]))).toContain("cannot be matched to a session");
    expect(refusal(routed, "default", "stream_pane", { target: "%9" })).toContain("cannot be matched to a session");
  });

  test("stream_browser names a session, a tmux session or both", () => {
    const routed = boot();
    expect(refusal(routed, "default", "stream_browser", { key: S_WORK })).toContain("syncs to server work");
    expect(refusal(routed, "default", "stream_browser", { key: S_ME, session_uuid: S_WORK })).toContain("syncs to server work");
    expect(refusal(routed, "default", "stream_browser", { key: S_ME, session_uuid: S_ME })).toBeNull();
    expect(refusal(routed, "default", "stream_browser", { key: "cc-claude-1", tmux_session: "cc-claude-1" }, new Map([["cc-claude-1", [{ sessionId: S_LAB }]]]))).toContain("syncs to server lab");
    expect(refusal(routed, "default", "stream_browser", { key: "cc-claude-1", tmux_session: "cc-claude-1" }, new Map([["cc-claude-1", [{ sessionId: S_ME }]]]))).toBeNull();
  });

  test("admitCommands asks for the panes a command names and nothing else", async () => {
    const routed = boot();
    const asked: string[] = [];
    const lookup = async (t: string) => { asked.push(t); return t === "%1" ? [{ sessionId: S_WORK }] : [{ sessionId: S_ME }]; };
    const logs: string[] = [];
    const out = await admitCommands([cmd("stream_pane", { target: "%1" }, "p1"), cmd("stream_pane", { target: "%2" }, "p2"), cmd("send_keys", { conversation_id: "conv-me" }, "k1"), cmd("stream_browser", { key: S_ME }, "b1")], DEFAULT_CONFIG, (l) => logs.push(l), lookup);
    expect(out.map((c) => c.id)).toEqual(["p2", "k1", "b1"]);
    expect(asked).toEqual(["%1", "%2"]);
    expect(logs[0]).toContain("pane %1 runs a session that syncs to server work");
    expect(h.seen.find((s) => s.path === "/cli/command-result")?.text).not.toContain(WORK.token);
    expect(routed.ledger.serverOfConversation("conv-me")).toBe("default");
  });

  test("a pane target is looked up only for a value the ledger does not already know", () => {
    const routed = boot();
    expect(paneTargets(cmd("stream_browser", { key: S_WORK, tmux_session: "cc-1" }), routed.ledger)).toEqual(["cc-1"]);
    expect(paneTargets(cmd("stream_pane", { target: "%3" }), routed.ledger)).toEqual(["%3"]);
    expect(paneTargets(cmd("kill_session", { session_id: S_ME }), routed.ledger)).toEqual([]);
  });
});

describe("what is not listed", () => {
  test("a command this daemon has no entry for is read by what its arguments are called", () => {
    const routed = boot();
    expect(refusal(routed, "default", "future_command", { session_id: S_WORK })).toContain("syncs to server work");
    expect(refusal(routed, "default", "future_command", { cwd: "/w/app" })).toContain("server work");
    expect(refusal(routed, "default", "future_command", { target: "%1" })).toContain("cannot be matched to a session");
    expect(refusal(routed, "default", "future_command", { note: "see /w/app and " + S_WORK })).toBeNull();
  });

  test("every command the daemon's switch runs is listed (the argument names are held to its handlers in attribution.args.test.ts)", () => {
    const source = fs.readFileSync(path.join(import.meta.dir, "..", "daemon.ts"), "utf-8");
    const start = source.indexOf("async function executeRemoteCommand(");
    const body = source.slice(start, source.indexOf("\nasync function ", start + 100));
    const cases = [...body.matchAll(/^ {6}case "([a-z_]+)":/gm)].map((m) => m[1]);
    expect(cases.length).toBeGreaterThan(40);
    expect(cases.filter((c) => !(c in COMMAND_ARGS))).toEqual([]);
    expect(Object.keys(COMMAND_ARGS).filter((c) => !cases.includes(c))).toEqual([]);
    expect(namedBy({ command: "start_session" }).places).toEqual([""]);
  });
});
