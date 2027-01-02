// What a fork says about its account is read by everyone who can read the fork: a teammate, and a
// signed-out reader with a share link. The row keeps the account from them (readsSessionAccount,
// SHARE_HIDDEN_CONVERSATION_FIELDS), so the line may not name it either.
//
// The whole way, with made-up people: the real forkFromMessage makes the fork and its command, the
// CLI's own noteForkAccount and sayForkNotices (and sayBackendFallback) say what they say through the
// real api.messages.addMessages, and a teammate and a share-link reader read the thread with the
// real queries. Mia and Ada both hide their address. Mia's session is pinned to `mia.cole`, and her
// machine also holds `mia.sideclient` and Ada's shared login `pool-ada.admin`.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { noteForkAccount, noteForkFallback, resetForkNotices, sayBackendFallback, sayForkNotices } from "../../cli/src/claudeSdk/forkNotice";

const PARENT = "11111111-1111-4111-8111-111111111111";
const MADE_UP = ["mia.cole", "mia.sideclient", "pool-ada.admin", "ada", "example.com", "saved:", "/home/mia"];
/** What this machine's account check says: names, and every saved account, as the real one does. */
const PROBLEM = 'no saved account named "mia.cole" on this machine (saved: mia.sideclient, pool-ada.admin). Sign into it, then run: cast accounts save mia.cole';
const LEAKY_REASON = "host did not start: /home/mia/bin/claude could not sign in as mia.cole@example.com";

async function world(parent: Record<string, unknown> = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const mia = await ctx.db.insert("users", { name: "Mia", email: "mia.cole@example.com", hide_email: true } as any);
    const ada = await ctx.db.insert("users", { name: "Ada", email: "ada@example.com", hide_email: true } as any);
    const tess = await ctx.db.insert("users", { name: "Tess", email: "tess@example.com" } as any);
    const team = await ctx.db.insert("teams", { name: "T", created_at: now, invite_code: "t" });
    for (const user_id of [mia, ada, tess]) await ctx.db.insert("team_memberships", { user_id, team_id: team, role: "member", joined_at: now } as any);
    for (const [device_id, last_seen] of [["laptop", now], ["desktop", now - 30 * 24 * 3600_000]] as const) {
      await ctx.db.insert("devices", { user_id: mia, device_id, label: device_id, platform: "darwin", last_seen, local_project_roots: ["/Users/mia/app"] });
    }
    const conv = await ctx.db.insert("conversations", {
      user_id: mia, team_id: team, is_private: false, agent_type: "claude_code", session_id: PARENT, project_path: "/Users/mia/app", git_root: "/Users/mia/app",
      started_at: now, updated_at: now, message_count: 3, status: "active", owner_device_id: "laptop", cc_account: "mia.cole", share_token: "share-tok",
      ...parent,
    } as any);
    for (const [i, role] of (["user", "assistant", "user"] as const).entries()) {
      await ctx.db.insert("messages", { conversation_id: conv, message_uuid: `m${i}`, role, content: `message ${i}`, timestamp: now + i });
    }
    return { mia, ada, tess, conv };
  });
  const as = (who: "mia" | "tess") => t.withIdentity({ subject: `${ids[who]}|session` });

  /** Mia (or Tess) forks the session; the fork's id and the commands that open it. A fork of a team session is shared with the team, as its parent is. */
  const fork = async (who: "mia" | "tess" = "mia") => {
    const made: any = await as(who).mutation(api.conversations.forkFromMessage, { conversation_id: ids.conv } as any);
    const forkId = made.conversation_id ?? made._id ?? made;
    const { commands, row } = await t.run(async (ctx) => {
      await ctx.db.patch(forkId, { is_private: false, team_id: (await ctx.db.get(ids.conv) as any).team_id, share_token: "fork-share-tok" } as any);
      return {
        row: await ctx.db.get(forkId) as any,
        commands: (await ctx.db.query("daemon_commands").collect()).filter((c) => c.command === "fork_session" || c.command === "resume_session").map((c) => ({ command: c.command, args: c.args! })),
      };
    });
    return { forkId: String(forkId), commands, row };
  };

  /** The daemon's SyncService.addMessages, as far as the fork's line goes: the row goes through the real mutation, as its person. */
  const server = (pin: { cc_account: string | null; cc_account_auto?: boolean } | null = null) => ({
    pinForResume: async () => pin,
    addMessages: async (p: { conversationId: string; messages: Array<{ messageUuid?: string; role: string; subtype?: string; content: string; timestamp: number }> }) => {
      await as("mia").mutation(api.messages.addMessages, {
        conversation_id: p.conversationId,
        messages: p.messages.map((m) => ({ message_uuid: m.messageUuid, role: m.role, subtype: m.subtype, content: m.content, timestamp: m.timestamp })),
      } as any);
      return { inserted: p.messages.length, ids: [] };
    },
  });

  /** Everything each kind of reader gets of the fork's thread: the whole conversation read and the live tail. */
  const readers = async (forkId: string) => {
    const read = async (client: any, extra: Record<string, unknown> = {}) => {
      const conversation: any = await client.query(api.conversations.getConversation, { conversation_id: forkId, ...extra });
      const tail: any = await client.query(api.conversations.listMessagesTail, { conversation_id: forkId, after_timestamp: 0, ...extra });
      return { conversation, tail };
    };
    return { teammate: await read(as("tess")), shareLink: await read(t, { share_token: "fork-share-tok" }) };
  };
  return { t, ids, fork, server, readers };
}

const says = (read: { conversation: any; tail: any }) => [
  ...((read.conversation?.messages ?? []) as any[]).map((m) => m.content),
  ...((read.tail?.messages ?? []) as any[]).map((m) => m.content),
].filter((c): c is string => typeof c === "string" && !c.startsWith("message "));

const noMadeUpName = (text: string) => { for (const name of MADE_UP) expect(text.toLowerCase()).not.toContain(name); };

describe("the line a fork says names no account, address or list of saved accounts, for anyone who reads the fork", () => {
  test("the original is on another machine: the owner hides her address, and a teammate and a share link read the line without it", async () => {
    resetForkNotices();
    const w = await world({ owner_device_id: "desktop" });
    const { forkId, commands, row } = await w.fork();
    expect(row.cc_account).toBeUndefined();
    expect(commands.length).toBeGreaterThan(0);
    for (const c of commands) noteForkAccount(c);
    // The fork opened in the terminal where it should have had a direct connection, and the machine says why.
    noteForkFallback(forkId, LEAKY_REASON);
    const logged: string[] = [];
    await sayForkNotices(true, forkId, { server: w.server() as never, problem: () => PROBLEM, log: (l) => logged.push(l) });

    const { teammate, shareLink } = await w.readers(forkId);
    for (const read of [teammate, shareLink]) {
      const lines = says(read);
      // Not vacuous: the line is in the thread for both of them, and says what happened and what the fork runs on.
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.join("\n")).toContain("default account");
      for (const line of lines) noMadeUpName(line);
    }
    // The row keeps the account from both readers, so nothing else of the fork names it either.
    for (const read of [teammate, shareLink]) expect(read.conversation?.cc_account ?? null).toBeNull();
    // The detail is for this machine's log.
    expect(logged.join("\n")).toContain("mia.cole@example.com");
  });

  test("the pin came along but this machine cannot launch it: the fork's line says so without the account or the saved list", async () => {
    resetForkNotices();
    const w = await world();
    const { forkId, commands, row } = await w.fork();
    expect(row.cc_account).toBe("mia.cole");
    for (const c of commands) noteForkAccount(c);
    const logged: string[] = [];
    await sayForkNotices(true, forkId, { server: w.server({ cc_account: "mia.cole" }) as never, problem: () => PROBLEM, log: (l) => logged.push(l) });

    const { teammate, shareLink } = await w.readers(forkId);
    for (const read of [teammate, shareLink]) {
      const lines = says(read);
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.join("\n")).toContain("default account");
      for (const line of lines) noMadeUpName(line);
    }
    expect(logged.join("\n")).toContain("pool-ada.admin");
  });

  test("a manual switch that fell back to the terminal says so without the reason", async () => {
    resetForkNotices();
    const w = await world();
    const { forkId } = await w.fork();
    const logged: string[] = [];
    await sayBackendFallback(w.server() as never, forkId, LEAKY_REASON, (l) => logged.push(l));

    const { teammate, shareLink } = await w.readers(forkId);
    for (const read of [teammate, shareLink]) {
      const lines = says(read);
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.join("\n")).toContain("runs in the terminal");
      for (const line of lines) noMadeUpName(line);
    }
    expect(logged.join("\n")).toContain("/home/mia/bin/claude");
  });

  test("a teammate's fork of the session gets no line about the owner's account at all", async () => {
    resetForkNotices();
    const w = await world();
    await w.t.run(async (ctx) => { await ctx.db.insert("session_owners", { conversation_id: w.ids.conv, user_id: w.ids.tess, added_by: w.ids.mia, added_at: Date.now() }); });
    const { forkId, commands, row } = await w.fork("tess");
    expect(row.cc_account).toBeUndefined();
    for (const c of commands) { noteForkAccount(c); expect(c.args).not.toContain("mia.cole"); }
    await sayForkNotices(true, forkId, { server: w.server() as never, problem: () => PROBLEM, log: () => {} });
    const { teammate, shareLink } = await w.readers(forkId);
    for (const read of [teammate, shareLink]) expect(says(read)).toEqual([]);
  });
});
