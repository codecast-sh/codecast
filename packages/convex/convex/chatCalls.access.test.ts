import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { chatRelayClientId } from "./lib/chatWakeIds";
import { wakeMentionedParties } from "./chat";

setDefaultTimeout(60_000);

// What a room or a call hands on, and to whom: a session it feeds, a session
// that posted in it, a Slack channel, a board, the lines typed in earlier
// huddles, a seat.

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const user = (name: string) => ctx.db.insert("users", { name, email: `${name}@example.test`, github_username: name } as any);
    const [ada, ben, cy] = [await user("ada"), await user("ben"), await user("cy")];
    const features = { chat: true, calls: true, org: true };
    const team = await ctx.db.insert("teams", { name: "one", created_at: 1, features } as any);
    const other = await ctx.db.insert("teams", { name: "two", created_at: 1, features } as any);
    const join = (user_id: any, team_id: any, role = "member") => ctx.db.insert("team_memberships", { user_id, team_id, role, joined_at: 1, visibility: "full" } as any);
    await join(ada, team, "admin"); await join(ben, team); await join(cy, other);
    await ctx.db.patch(cy, { team_id: other, active_team_id: other } as any);
    return { ada, ben, cy, team, other };
  });
  let n = 0;
  const run = <T,>(fn: (ctx: any) => Promise<T>) => t.run(fn as any) as Promise<T>;
  const as = (id: any) => t.withIdentity({ subject: `${id}|s` });
  const session = (user_id: any, team_id: any, extra: any = {}) => run((ctx) => ctx.db.insert("conversations", {
    user_id, team_id, agent_type: "claude_code", session_id: crypto.randomUUID(), short_id: `jx7s${String(n++).padStart(3, "0")}`, title: "Secret session",
    started_at: 1, updated_at: 1, message_count: 0, status: "active", is_private: true, ...extra,
  })) as Promise<any>;
  const channel = async (kind: any, members: any[]) => {
    const { channel_id } = await as(ids.ada).mutation(api.chat.createChannel, { team_id: ids.team, name: `room-${n++}`, kind, member_ids: members });
    return channel_id as any;
  };
  const queued = (conversation_id: any) => run((ctx) => ctx.db.query("pending_messages").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversation_id)).collect());
  return { t, ...ids, run, as, session, channel, queued };
}

describe("a call's routes", () => {
  const rec = () => `rec:${crypto.randomUUID()}`;
  test("a session the caller cannot reach is never fed, linked or mirrored", async () => {
    const w = await world();
    const target = String(await w.session(w.ada, w.team));
    const { transcript_id } = await w.as(w.cy).mutation(api.transcripts.start, { room_key: rec(), routes: [{ kind: "session", target, mode: "live", sent_seq: 0 }] });
    await w.as(w.cy).mutation(api.transcripts.setRoutes, { transcript_id: transcript_id!, routes: [{ kind: "session", target, mode: "live", sent_seq: 0 }] });
    await expect(w.as(w.cy).mutation(api.transcripts.addRoute, { transcript_id: transcript_id!, kind: "session", target: target.slice(0, 7), mode: "live" })).rejects.toThrow();
    expect(await w.run((ctx) => ctx.db.query("call_agent_feeds").collect())).toEqual([]);
    expect(await w.run((ctx) => ctx.db.query("call_session_links").collect())).toEqual([]);
  });

  test("one the caller owns is fed, until they lose it", async () => {
    const w = await world();
    const target = await w.session(w.ada, w.team, { is_private: false });
    const { transcript_id } = await w.as(w.ben).mutation(api.transcripts.start, { room_key: rec(), routes: [{ kind: "session", target: String(target), mode: "live", sent_seq: 0 }] });
    expect(await w.run((ctx) => ctx.db.query("call_agent_feeds").collect())).toHaveLength(1);
    await w.run(async (ctx) => {
      await ctx.db.patch(target, { is_private: true });
      await ctx.db.insert("messages", { conversation_id: target, message_uuid: "a1", role: "assistant", content: "private reply", timestamp: Date.now() + 5 });
    });
    await w.t.mutation(internal.callChat.mirrorAgentTurn, { conversation_id: target });
    const rows = await w.run((ctx) => ctx.db.query("call_chat_messages").collect());
    expect(rows.filter((r: any) => r.transcript_id === transcript_id && r.text)).toEqual([]);
    expect(await w.run((ctx) => ctx.db.query("call_agent_feeds").collect())).toEqual([]);
  });

  test("a Slack channel answers only to its own team, and a private one to its room's people", async () => {
    const w = await world();
    const room = await w.channel("private", []);
    await w.run(async (ctx) => {
      const anchor = await ctx.db.insert("anchors", { scope_type: "team", team_id: w.team, bot_user_id: w.ada, host_user_id: w.ada, name: "bot", status: "active", created_at: 1, updated_at: 1 });
      const install = await ctx.db.insert("slack_installations", { workspace_id: "W1", team_id: w.team, bot_token: "bot-token", bot_user_id: "UB", installed_by: w.ada, created_at: 1, updated_at: 1 });
      for (const channel_key of ["C1", "C2"]) await ctx.db.insert("anchor_channels", { anchor_id: anchor, surface: "slack", channel_key, workspace_key: "W1", created_at: 1 });
      await ctx.db.insert("slack_channel_links", {
        team_id: w.team, installation_id: install, workspace_id: "W1", slack_channel_id: "C2", slack_channel_private: true, chat_channel_id: room, kind: "channel",
        direction: "both", options: {}, created_at: 1, updated_at: 1, created_by: w.ada,
      });
    }).catch((e) => { throw new Error(`fixture: ${e.message}`); });
    const token = (channel: string, team_id: any, as_user: any) => w.t.query(internal.transcripts.slackTokenForChannel, { channel, team_id, as_user } as any);
    expect(await token("C1", w.team, w.ben)).toBe("bot-token");
    expect(await token("C1", w.other, w.cy)).toBeNull();
    expect(await token("C2", w.team, w.ada)).toBe("bot-token");
    expect(await token("C2", w.team, w.ben)).toBeNull();
  });
});

describe("a private channel after someone is removed", () => {
  test("a session they brought in stops hearing it and opens nothing", async () => {
    const w = await world();
    const room = await w.channel("private", [w.ben]);
    const mine = await w.session(w.ben, w.team);
    await w.as(w.ben).mutation(api.chatAgents.addChannelAgents, { channel_id: room, refs: [String(mine)] });
    await w.as(w.ada).mutation(api.chat.sendMessage, { channel_id: room, content: "before", client_id: "c1" });
    expect((await w.queued(mine)).length).toBe(1);
    await w.as(w.ada).mutation(api.chat.removeChannelMember, { channel_id: room, user_id: w.ben });
    await w.as(w.ada).mutation(api.chat.sendMessage, { channel_id: room, content: "after", client_id: "c2" });
    expect((await w.queued(mine)).length).toBe(1);
    await expect(w.as(w.ben).mutation(api.chat.sendMessage, { channel_id: room, content: "hi", client_id: "c3" })).rejects.toThrow();
  });

  test("a session that posted in a thread gets no more replies", async () => {
    const w = await world();
    const room = await w.channel("private", [w.ben]);
    const mine = await w.session(w.ben, w.team, { is_private: false });
    const root = await w.run((ctx) => ctx.db.insert("chat_messages", {
      channel_id: room, team_id: w.team, user_id: w.ben, content: "from my session", origin: "agent", origin_session_id: String(mine), created_at: 1, updated_at: 1, client_id: "r",
    }));
    const reply = async (client_id: string) => {
      const sent: any = await w.as(w.ada).mutation(api.chat.sendMessage, { channel_id: room, content: "reply", client_id, thread_root_id: root as any });
      return (await w.queued(mine)).some((m: any) => m.client_id === chatRelayClientId(sent.message_id));
    };
    expect(await reply("r1")).toBe(true);
    await w.as(w.ada).mutation(api.chat.removeChannelMember, { channel_id: room, user_id: w.ben });
    expect(await reply("r2")).toBe(false);
  });

  test("leaving the team stops a public channel's lines too", async () => {
    const w = await world();
    const room = await w.channel("agents", []);
    const mine = await w.session(w.ben, w.team, { is_private: false });
    await w.as(w.ben).mutation(api.chatAgents.addChannelAgents, { channel_id: room, refs: [String(mine)] });
    await w.run(async (ctx) => { for (const m of await ctx.db.query("team_memberships").collect()) if (m.user_id === w.ben) await ctx.db.delete(m._id); });
    await w.as(w.ada).mutation(api.chat.sendMessage, { channel_id: room, content: "after", client_id: "c2" });
    expect(await w.queued(mine)).toEqual([]);
  });

  test("a private channel's name is not confirmed to someone outside it", async () => {
    const w = await world();
    await w.as(w.ada).mutation(api.chat.createChannel, { team_id: w.team, name: "layoffs", kind: "private" });
    await expect(w.as(w.ben).mutation(api.chat.createChannel, { team_id: w.team, name: "layoffs" })).rejects.toThrow(/name/i);
    expect((await w.as(w.ada).mutation(api.chat.createChannel, { team_id: w.team, name: "layoffs" })).created).toBe(false);
  });
});

describe("a private channel's huddle", () => {
  const huddle = async (w: Awaited<ReturnType<typeof world>>) => {
    const room = await w.channel("private", []);
    const room_key = `channel:${room}`;
    const call = (status: string, started_at: number) => w.run((ctx) => ctx.db.insert("transcripts", {
      room_key, team_id: w.team, started_by: w.ada, status, started_at, routes: [], last_seq: 0, short_id: `cl-${started_at}`,
    })) as Promise<any>;
    return { room, room_key, call };
  };

  test("its board opens for the channel's people alone", async () => {
    const w = await world();
    const { room_key, call } = await huddle(w);
    const live = await call("live", Date.now());
    const mine = await w.session(w.ada, w.team);
    const board: any = await w.t.mutation(internal.callStage.ensureBoardForFeed, { transcript_id: live, user_id: w.ada, conversation_id: mine });
    const doc: any = await w.run((ctx) => ctx.db.get(board));
    expect(doc.workspace).toBe(`user:${w.ada}`);
    expect(room_key).toContain("channel:");
  });

  test("someone rung in reads the lines of this huddle, not earlier ones", async () => {
    const w = await world();
    const { room_key, call } = await huddle(w);
    const old = await call("ended", 1000);
    const live = await call("live", Date.now());
    await w.run(async (ctx) => {
      for (const [transcript_id, text] of [[old, "earlier words"], [undefined, "loose words"], [live, "today's words"]] as const) {
        await ctx.db.insert("call_chat_messages", { room_key, team_id: w.team, user_id: w.ada, text, ...(transcript_id ? { transcript_id } : {}) });
      }
      await ctx.db.insert("call_invites", { room_key, team_id: w.team, from_user: w.ada, to_user: w.ben, status: "accepted", created_at: Date.now(), answered_at: Date.now(), responded_at: Date.now() });
      await ctx.db.insert("call_members", { room_key, team_id: w.team, user_id: w.ada, joined_at: Date.now(), last_seen: Date.now() });
    });
    const lines = async (who: any, transcript_id?: any) => ((await w.as(who).query(api.callChat.list, { room_key, ...(transcript_id ? { transcript_id } : {}) })) ?? []).map((r: any) => r.text);
    expect(await lines(w.ada)).toEqual(["earlier words", "loose words", "today's words"]);
    expect(await lines(w.ben)).toEqual(["today's words"]);
    expect(await lines(w.ben, old)).toEqual([]);
  });
});

describe("media before a seat", () => {
  for (const removal of ["channel", "team"] as const) {
    test(`${removal} removal puts out a connection even if joinRoom never ran`, async () => {
      const w = await world();
      const channel_id = await w.channel("private", [w.ben]);
      const room_key = `channel:${channel_id}`;
      const mint = () => w.as(w.ben).mutation(internal.calls.authForToken, { room_key });
      const grants = () => w.t.run((ctx) => ctx.db.query("call_media_grants").collect());
      expect(await mint()).toMatchObject({ user_id: w.ben });
      const [old] = await grants();
      expect(await mint()).not.toBeNull();
      await w.t.mutation(internal.callMediaGrants.forgetMediaGrant, { grant_id: old._id });
      expect(await grants()).toHaveLength(1);
      expect(await w.t.run((ctx) => ctx.db.query("call_members").collect())).toEqual([]);
      if (removal === "team") {
        await w.as(w.ada).mutation(api.teams.removeMember, { team_id: w.team, member_user_id: w.ben });
      } else {
        await w.as(w.ada).mutation(api.chat.removeChannelMember, { channel_id, user_id: w.ben });
      }
      expect(await mint()).toBeNull();
      expect(await grants()).toEqual([]);
      const jobs = await w.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
      expect(jobs.filter((j) => j.name === "callMediaGrants:putOutMember").map((j) => j.args[0]))
        .toEqual([{ room_key, user_id: w.ben, tail: 0 }]);
      const skipRemoval = () => w.t.mutation(internal.callMediaGrants.afterSeatEnded, { room_key, user_id: w.ben });
      expect(await skipRemoval()).toBe(false);
      if (removal === "channel") {
        await w.as(w.ada).mutation(api.chat.addChannelMembers, { channel_id, member_ids: [w.ben] });
        expect(await mint()).not.toBeNull();
        expect(await skipRemoval()).toBe(true);
        expect(await w.as(w.ben).mutation(api.calls.joinRoom, { room_key, prewarm: true })).toMatchObject({ prewarm: true });
      }
    });
  }
});

test("leaving the team gives up the seat in its running call", async () => {
  const w = await world();
  const room_key = `dm:${[String(w.ada), String(w.ben)].sort().join(":")}`;
  await w.run((ctx) => ctx.db.insert("call_members", { room_key, team_id: w.team, user_id: w.ben, joined_at: Date.now(), last_seen: Date.now() }));
  await w.as(w.ada).mutation(api.teams.removeMember, { team_id: w.team, member_user_id: w.ben });
  expect(await w.run((ctx) => ctx.db.query("call_members").collect())).toEqual([]);
  // A seat that outlived the membership all the same is worth nothing.
  await w.run((ctx) => ctx.db.insert("call_members", { room_key, team_id: w.team, user_id: w.ben, joined_at: Date.now(), last_seen: Date.now() }));
  expect((await w.as(w.ben).mutation(api.calls.heartbeat, { room_key })).ok).toBe(false);
  await expect(w.as(w.ben).mutation(api.calls.setRoomLocked, { room_key, locked: true })).rejects.toThrow();
});

describe("the people a room lends its reach to", () => {
  test("a line in a community room wakes the team's roles only when the team wrote it", async () => {
    const w = await world();
    const lead = await w.session(w.ada, w.team, { is_private: false });
    const { room, role } = await w.run(async (ctx) => {
      const now = Date.now();
      const role = await ctx.db.insert("org_roles", { short_id: "or-1", scope_type: "team", team_id: w.team, host_user_id: w.ada, name: "Release", handle: "release", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: w.ada }, status: "active", conversation_id: lead, created_by: w.ada, created_at: now, updated_at: now });
      const room = await ctx.db.insert("chat_channels", { team_id: w.team, name: "community", kind: "community", created_by: w.ada, created_at: now });
      return { room, role };
    });
    const say = (sender: any) => w.run(async (ctx) => {
      const id = await ctx.db.insert("chat_messages", { channel_id: room, team_id: w.team, author_user_id: sender, author_kind: "user", content: "@release ship it", created_at: Date.now() });
      return await wakeMentionedParties(ctx, { channel: await ctx.db.get(room), message: await ctx.db.get(id), root: null, senderId: sender, senderName: "x", roles: [await ctx.db.get(role)], sessions: [] } as any);
    });
    expect(await say(w.cy)).toMatchObject({ roles: 0, folded: 0, skipped: [] });
    expect(await w.queued(lead)).toEqual([]);
    const mine = await say(w.ben);
    expect(mine.roles + mine.folded + mine.skipped.length).toBe(1);
  });

  test("the Slack app adds people to a private channel for whoever manages its room", async () => {
    const w = await world();
    const room = await w.channel("private", [w.ben]);
    await w.run(async (ctx) => {
      const install = await ctx.db.insert("slack_installations", { workspace_id: "W1", team_id: w.team, bot_token: "bot-token", bot_user_id: "UB", scopes: "groups:write", installed_by: w.ada, created_at: 1, updated_at: 1 });
      await ctx.db.insert("slack_channel_links", { team_id: w.team, installation_id: install, workspace_id: "W1", slack_channel_id: "C9", slack_channel_private: true, chat_channel_id: room, kind: "channel", direction: "both", options: {}, created_by: w.ada, created_at: 1, updated_at: 1 });
    });
    const auth = (user_id: any) => w.t.query(internal.slackSync.memberActionAuth, { user_id, chat_channel_id: room }) as Promise<any>;
    expect(await auth(w.ben)).toMatchObject({ ok: true, writer_token: null });
    expect(await auth(w.ada)).toMatchObject({ ok: true, writer_token: "bot-token" });
  });
});
