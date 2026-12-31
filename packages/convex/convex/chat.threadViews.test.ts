// How far a person read a chat thread: chat.markThreadViewed writes it,
// getThread.last_read_at answers it, and it is never a follow.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { purgeChatMembership } from "./lib/chatMembershipPurge";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(30_000);

const backends: any[] = [];
afterEach(async () => {
  for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
});

/** Ana's thread of two replies in a public room; Ben and Cy only read. */
async function world(kind: "public" | "private" = "public") {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now() - 60_000;
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "T", features: { chat: true }, created_at: now } as any);
    const user = (name: string) => ctx.db.insert("users", { name, active_team_id: team } as any);
    const [ana, ben, cy] = [await user("Ana"), await user("Ben"), await user("Cy")];
    const outsider = await ctx.db.insert("users", { name: "Out" } as any);
    for (const u of [ana, ben, cy]) {
      await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: now } as any);
    }
    const room = (name: string, k: string) => ctx.db.insert("chat_channels", { team_id: team, name, kind: k, created_by: ana, created_at: now, updated_at: now } as any);
    const [channel, elsewhere] = [await room("design", kind), await room("random", "public")];
    if (kind === "private") {
      for (const u of [ana, ben]) {
        await ctx.db.insert("chat_channel_members", { channel_id: channel, user_id: u, team_id: team, added_by: ana, created_at: now } as any);
      }
    }
    return { team, ana, ben, cy, outsider, channel, elsewhere };
  });
  const as = (u: Id<"users">) => t.withIdentity({ subject: `${u}|session` });
  const say = async (u: Id<"users">, content: string, root?: Id<"chat_messages">, channel = ids.channel) =>
    (await as(u).mutation(api.chat.sendMessage, { channel_id: channel, content, ...(root ? { thread_root_id: root } : {}) })).message_id as Id<"chat_messages">;
  const root = await say(ids.ana, "root");
  const first = await say(ids.ana, "first", root);
  const second = await say(ids.ana, "second", root);
  return {
    t, ids, as, say, root, first, second,
    at: (id: Id<"chat_messages">) => t.run(async (ctx) => (await ctx.db.get(id))!.created_at),
    seen: async (u: Id<"users">) => (await as(u).query(api.chat.getThread, { root_id: root })).last_read_at,
    view: (u: Id<"users">, id: Id<"chat_messages">) =>
      as(u).mutation(api.chat.markThreadViewed, { root_id: root, last_read_message_id: id }),
    rows: (table: "chat_thread_views" | "thread_reads" | "chat_reads", u?: Id<"users">) =>
      t.run(async (ctx) => (await ctx.db.query(table).collect()).filter((r) => !u || r.user_id === u)),
  };
}

describe("how far a thread was read", () => {
  test("fetching the thread marks nothing", async () => {
    const { ids, seen, rows } = await world();
    expect(await seen(ids.ben)).toBeNull();
    expect(await seen(ids.ben)).toBeNull();
    expect(await rows("chat_thread_views")).toEqual([]);
  });

  test("a view moves the reader's own mark to that reply, and a later reply is past it", async () => {
    const { ids, root, second, say, at, seen, view } = await world();
    await view(ids.ben, second);
    expect(await seen(ids.ben)).toBe(await at(second));
    expect(await seen(ids.cy)).toBeNull();
    const third = await say(ids.ana, "third", root);
    expect(await seen(ids.ben)).toBe(await at(second));
    expect(await at(third)).toBeGreaterThan(await at(second));
  });

  test("the mark never moves back, and one row holds it", async () => {
    const { ids, first, second, at, seen, view, rows } = await world();
    await view(ids.ben, first);
    await view(ids.ben, second);
    expect((await view(ids.ben, first)).last_read_at).toBe(await at(second));
    expect(await seen(ids.ben)).toBe(await at(second));
    expect(await rows("chat_thread_views")).toHaveLength(1);
  });

  test("a view follows nothing: no Threads row, then or on the next reply, and no channel mark", async () => {
    const { ids, as, root, second, say, view, rows } = await world();
    await view(ids.ben, second);
    await say(ids.ana, "third", root);
    expect(await rows("thread_reads", ids.ben)).toEqual([]);
    expect(await rows("chat_reads", ids.ben)).toEqual([]);
    expect((await as(ids.ben).query(api.threads.listMine, {})).entries).toEqual([]);
  });

  test("a participant's Threads mark counts too, and a view leaves their follow alone", async () => {
    const { ids, root, first, say, at, seen, view, rows } = await world();
    const mine = await say(ids.ben, "mine", root);
    const before = await rows("thread_reads", ids.ben);
    expect(await seen(ids.ben)).toBe(await at(mine));
    await view(ids.ben, first);
    expect(await seen(ids.ben)).toBe(await at(mine));
    expect(await rows("thread_reads", ids.ben)).toEqual(before);
  });

  test("a message outside the thread moves nothing", async () => {
    const { ids, say, seen, view } = await world();
    expect((await view(ids.ben, await say(ids.ana, "same room"))).last_read_at).toBeNull();
    expect((await view(ids.ben, await say(ids.ana, "other room", undefined, ids.elsewhere))).last_read_at).toBeNull();
    expect(await seen(ids.ben)).toBeNull();
  });

  test("only someone who can read the room can mark its threads", async () => {
    const { ids, second, seen, view, rows } = await world("private");
    await view(ids.ben, second);
    for (const u of [ids.cy, ids.outsider]) {
      await expect(view(u, second)).rejects.toThrow("Channel not found");
      expect(await seen(u)).toBeNull();
    }
    expect(await rows("chat_thread_views")).toHaveLength(1);
  });

  test("leaving the room or the team takes the marks along", async () => {
    const { t, ids, as, second, view, rows } = await world("private");
    await view(ids.ana, second);
    await view(ids.ben, second);
    await as(ids.ana).mutation(api.chat.removeChannelMember, { channel_id: ids.channel, user_id: ids.ben });
    expect((await rows("chat_thread_views")).map((r) => r.user_id)).toEqual([ids.ana]);
    await t.run(async (ctx) => { await purgeChatMembership(ctx as any, ids.ana, ids.team); });
    expect(await rows("chat_thread_views")).toEqual([]);
  });
});
