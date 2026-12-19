// The default server's commands are held to the same rules as a lane's:
// the owner a conversation is pinned to first, the folder's rule only for a
// start that names no known conversation, and every conversation a command
// names is pinned to the server that sent it. Real router and ledger, the
// command result recorded by the HTTP layer.

import { describe, expect, test } from "bun:test";
import type { Config } from "../config/types.js";
import { serversHarness, ME, WORK } from "../test-helpers/serversHarness.js";
import { admitCommands, commandConfig, routedSync } from "./boot.js";
import type { LaneCommand } from "./lanes.js";
import { serversPath } from "./store.js";
import * as fs from "node:fs";

const h = serversHarness("servers-admit-");
const SESSION_W = "aaaaaaaa-0000-4000-8000-000000000001";
const SESSION_2 = "dddddddd-0000-4000-8000-000000000004";
const DEFAULT_CONFIG = { convex_url: "https://me.convex.cloud", auth_token: ME.token, user_id: ME.user } as Config;

const cmd = (id: string, command: string, args: object = {}): LaneCommand => ({ id, command, args: JSON.stringify(args) });

describe("a command the default server sends", () => {
  test("a start in a folder another server's rule owns is answered with the reason and never run", async () => {
    h.boot();
    const logs: string[] = [];
    const out = await admitCommands([cmd("c1", "start_session", { conversation_id: "conv-d", project_path: "/w/x" })], DEFAULT_CONFIG, (l) => logs.push(l));
    expect(out).toEqual([]);
    expect(logs[0]).toContain("/w/x is set to server work");
    const posted = h.seen.find((s) => s.path === "/cli/command-result");
    expect(posted?.origin).toBe("https://me.convex.site");
    expect(posted?.text).toContain(ME.token);
    expect(posted?.text).not.toContain(WORK.token);
    expect(routedSync()!.ledger.serverOfConversation("conv-d")).toBeUndefined();
    // Answered once, however often the server delivers it again.
    await admitCommands([cmd("c1", "start_session", { conversation_id: "conv-d", project_path: "/w/x" })], DEFAULT_CONFIG, () => {});
    expect(h.seen.filter((s) => s.path === "/cli/command-result")).toHaveLength(1);
  });

  test("a start in a folder no rule covers runs, and its conversation is the default's from then on", async () => {
    const svc = h.boot();
    const out = await admitCommands([cmd("c2", "start_session", { conversation_id: "conv-d", project_path: "/elsewhere/x" })], DEFAULT_CONFIG, () => {});
    expect(out.map((c) => c.id)).toEqual(["c2"]);
    expect(routedSync()!.ledger.serverOfConversation("conv-d")).toBe("default");
    h.seen.length = 0;
    // The session the daemon launches reports where it runs: the call follows the pin, not the folder it names.
    await svc.updateSessionId("conv-d", SESSION_2, "/w/x");
    expect(h.drain()).toEqual([["https://me.example", "conversations:updateSessionId"]]);
    expect(routedSync()!.ledger.serverOfSession(SESSION_2)).toBe("default");
  });

  test("a resume of a conversation the default already holds runs in a folder a rule gives away since, because the pin comes first", async () => {
    h.boot(h.store(), { [SESSION_2]: "conv-old" });
    const out = await admitCommands([cmd("c3", "resume_session", { conversation_id: "conv-old", project_path: "/w/x" })], DEFAULT_CONFIG, () => {});
    expect(out.map((c) => c.id)).toEqual(["c3"]);
  });

  test("a command for a conversation pinned to another server is refused, and a machine-wide command is not", async () => {
    h.boot();
    routedSync()!.ledger.pin(SESSION_W, "conv-w", "work");
    const logs: string[] = [];
    const out = await admitCommands([cmd("c4", "send_keys", { conversation_id: "conv-w" }), cmd("c5", "restart_daemon")], DEFAULT_CONFIG, (l) => logs.push(l));
    expect(out.map((c) => c.id)).toEqual(["c5"]);
    expect(logs[0]).toContain("one session, one server");
  });

  test("with the rules held back, a start is refused anywhere but a conversation already pinned still resumes", async () => {
    h.boot();
    routedSync()!.ledger.pin(SESSION_2, "conv-old", "default");
    fs.writeFileSync(serversPath(h.dir), "{ not json");
    const out = await admitCommands([
      cmd("c6", "start_session", { conversation_id: "conv-new", project_path: "/elsewhere" }),
      cmd("c7", "resume_session", { conversation_id: "conv-old", project_path: "/elsewhere" }),
    ], DEFAULT_CONFIG, () => {});
    expect(out.map((c) => c.id)).toEqual(["c7"]);
  });

  test("a single-server machine passes every command through untouched", async () => {
    h.boot(null);
    expect(routedSync()).toBeNull();
    const cmds = [cmd("c8", "start_session", { conversation_id: "conv-d", project_path: "/w/x" })];
    expect(await admitCommands(cmds, DEFAULT_CONFIG, () => {})).toBe(cmds);
    const live = { convex_url: "https://live" } as Config;
    expect(commandConfig(DEFAULT_CONFIG, live)).toBe(live);
    expect(commandConfig(DEFAULT_CONFIG, null)).toBe(DEFAULT_CONFIG);
  });
});
