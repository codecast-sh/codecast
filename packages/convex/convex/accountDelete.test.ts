import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { purgeAccountPass } from "./accountDelete";

const ME = "u".repeat(31) + "m";
const MATE = "u".repeat(31) + "t";
const note = (_id: string, author_id: string, conversation_id: string) => ({ _id, author_id, conversation_id, plan_id: "plan1", round: 1, client_id: _id, quote: "", body: "b", block_index: 0, created_at: 1, updated_at: 1 });

describe("purgeAccountPass", () => {
  test("an account too big for one pass is deleted over several, access first and the user row last", async () => {
    const conversations = Array.from({ length: 250 }, (_, i) => ({ _id: `conv${i}`, user_id: ME }));
    const db = makeFakeDb({
      users: [{ _id: ME, email: "me@x.org" }, { _id: MATE, email: "mate@x.org" }],
      authSessions: [{ _id: "as1", userId: ME }],
      authAccounts: [{ _id: "aa1", userId: ME }],
      api_tokens: [{ _id: "tok1", user_id: ME }, { _id: "tok2", user_id: MATE }],
      conversations: [...conversations, { _id: "mateconv", user_id: MATE }],
      recovery_passes: [
        { _id: "rp1", user_id: ME, started_at: 1, turns: [{ id: "conv0", at: 1, account: "me@x.org" }] },
        { _id: "rp2", user_id: ME, device_id: "host", started_at: 1 },
        { _id: "rp3", user_id: MATE, started_at: 1 },
      ],
      account_limits: [{ _id: "al1", user_id: ME, email: "me@x.org", limit_until: 2, limit_seen_at: 1 }, { _id: "al2", user_id: MATE, email: "me@x.org", limit_until: 2, limit_seen_at: 1 }],
      device_account_names: [{ _id: "dan1", user_id: ME, device_id: "mac", profiles: [{ name: "work", email: "me@x.org" }] }, { _id: "dan2", user_id: MATE, device_id: "mac", profiles: [] }],
      notifications: [{ _id: "n1", recipient_user_id: ME }],
      team_memberships: [{ _id: "tm1", user_id: ME }],
      account_notice_mails: [{ _id: "an1", user_id: ME }, { _id: "an2", user_id: MATE }],
      // My side answers on a teammate's session go with my account; theirs stay.
      side_answers: [{ _id: "sa1", user_id: ME, conversation_id: "mateconv" }, { _id: "sa2", user_id: MATE, conversation_id: "mateconv" }],
      // My paired phone and my texts with codecast's line go; a teammate's stay.
      phone_links: [{ _id: "pl1", user_id: ME }, { _id: "pl2", user_id: MATE }],
      // My "since you looked" notes go with my account; a teammate's note on the same session stays.
      session_recaps: [{ _id: "sr1", user_id: ME, conversation_id: "mateconv", created_at: 1 }, { _id: "sr2", user_id: MATE, conversation_id: "mateconv", created_at: 1 }],
      channel_messages: [{ _id: "cm1", user_id: ME, created_at: 1 }, { _id: "cm2", user_id: MATE, created_at: 1 }],
      // The tasks I shepherded stop with my account; a teammate's shepherd on the same task stays.
      task_shepherds: [{ _id: "ts1", user_id: ME, task_id: "t1", conversation_id: "conv1" }, { _id: "ts2", user_id: MATE, task_id: "t2", conversation_id: "mateconv" }],
      // Every text of my plans goes with my account; a teammate's stays.
      // My notes on a teammate's plan go with my account, sent or not; their notes on it stay, and so does the round.
      plan_notes: [note("pn1", ME, "mateconv"), { ...note("pn2", ME, "mateconv"), sent_at: 5 }, note("pn3", MATE, "mateconv")],
      plan_rounds: [{ _id: "pr1", plan_id: "plan1", conversation_id: "mateconv", round: 1, created_at: 1 }],
      plan_versions: [{ _id: "pv1", user_id: ME, doc_id: "doc1", kind: "agent", called_at: 1 }, { _id: "pv2", user_id: ME, doc_id: "doc1", kind: "edit", called_at: 2 }, { _id: "pv3", user_id: MATE, doc_id: "doc2", kind: "agent", called_at: 1 }],
    });
    const purged: string[] = [];
    const runMutation = async (_fn: any, a: any) => { await db.delete(rows("team_memberships").find((m: any) => m.user_id === a.user_id)._id); };
    const ctx: any = { db, runMutation, scheduler: { runAfter: async (_ms: number, _fn: any, a: any) => { if (a.conversation_id) purged.push(a.conversation_id); } } };
    const rows = (t: string) => (db as any)._tables[t] ?? [];

    expect(await purgeAccountPass(ctx, ME as any)).toBe(true);
    expect(rows("authSessions")).toEqual([]);
    expect(rows("api_tokens").map((r: any) => r._id)).toEqual(["tok2"]);
    expect(rows("users").length).toBe(2);

    let passes = 1;
    while (await purgeAccountPass(ctx, ME as any).then((more) => (passes++, more)));
    expect(passes).toBe(4);
    expect(purged.length).toBe(250);
    expect(rows("conversations").map((r: any) => r._id)).toEqual(["mateconv"]);
    expect(rows("recovery_passes").map((r: any) => r._id)).toEqual(["rp3"]);
    expect(rows("account_limits").map((r: any) => r._id)).toEqual(["al2"]);
    expect(rows("device_account_names").map((r: any) => r._id)).toEqual(["dan2"]);
    expect(rows("notifications")).toEqual([]);
    expect(rows("team_memberships")).toEqual([]);
    expect(rows("account_notice_mails").map((r: any) => r._id)).toEqual(["an2"]);
    expect(rows("side_answers").map((r: any) => r._id)).toEqual(["sa2"]);
    expect(rows("session_recaps").map((r: any) => r._id)).toEqual(["sr2"]);
    expect(rows("phone_links").map((r: any) => r._id)).toEqual(["pl2"]);
    expect(rows("channel_messages").map((r: any) => r._id)).toEqual(["cm2"]);
    expect(rows("task_shepherds").map((r: any) => r._id)).toEqual(["ts2"]);
    expect(rows("plan_versions").map((r: any) => r._id)).toEqual(["pv3"]);
    expect(rows("plan_notes").map((r: any) => r._id)).toEqual(["pn3"]);
    expect(rows("plan_rounds").map((r: any) => r._id)).toEqual(["pr1"]);
    expect(rows("authAccounts")).toEqual([]);
    expect(rows("users").map((r: any) => r._id)).toEqual([MATE]);
  });
});

// A deleted account leaves its teams as anyone who leaves does: a login on the team's machine is taken off it.
test("a deleted account leaves its team, and its login comes off the team's machines", async () => {
  const t = convexTest(schema as any, allModules as any);
  const ids = await t.run(async (ctx: any) => {
    const me = await ctx.db.insert("users", { name: "Me", email: "me@x.org" });
    const mate = await ctx.db.insert("users", { name: "Mate", email: "mate@x.org" });
    const team = await ctx.db.insert("teams", { name: "T", created_at: 1, invite_code: "t" });
    for (const user_id of [me, mate]) await ctx.db.insert("team_memberships", { user_id, team_id: team, role: user_id === mate ? "admin" : "member", joined_at: 1 });
    const host = await ctx.db.insert("team_hosts", { team_id: team, name: "Box", admin_user_id: mate, admin_linux_user: "ubuntu", device_id: "box", created_at: 1 });
    const login = await ctx.db.insert("team_host_members", { host_id: host, team_id: team, user_id: me, linux_user: "me", status: "active", created_at: 1 });
    return { me, team, login };
  });
  while (await t.run(async (ctx: any) => await purgeAccountPass(ctx, ids.me)));
  await t.run(async (ctx: any) => {
    expect(await ctx.db.get(ids.me)).toBeNull();
    expect((await ctx.db.query("team_memberships").collect()).length).toBe(1);
    expect((await ctx.db.get(ids.login))?.status).toBe("removing");
  });
});
