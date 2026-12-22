// The stored previews are clipped from rows the first and last user row do not
// always name: a tool result is a user row with no content and no sender, and
// a low-signal opener is skipped when first_prompt is stamped. A nameless link
// guest's send then sits in a preview whose sender no row lookup finds, and
// the preview reader must still never show any part of their address.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { performSessionSend } from "./pendingMessages";

setDefaultTimeout(120_000);

const NEUTRAL = "A teammate";
const LINK = ["8b1f5b63", "7d1e", "4e2d", "9b66", "000000000031"].join("-");
const FORK_LINK = ["8b1f5b63", "7d1e", "4e2d", "9b66", "000000000032"].join("-");
const LOCAL = "gus.lane";
const leaks = (v: unknown) => /gus\.lane/.test(JSON.stringify(v));

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const team = await ctx.db.insert("teams", { name: "Crew", invite_code: "CREW7777", created_at: 1 } as any);
    const owner = await ctx.db.insert("users", { name: "Owen Hart", email: "owen@example.com" } as any);
    const gus = await ctx.db.insert("users", { email: `${LOCAL}@example.com` } as any);
    await ctx.db.insert("team_memberships", { user_id: owner, team_id: team, role: "member", joined_at: 1 } as any);
    const base = { agent_type: "claude_code", started_at: now, updated_at: now, message_count: 0, status: "active", user_id: owner, team_id: team, is_private: true, skip_title_generation: true } as const;
    const conv = await ctx.db.insert("conversations", { ...base, session_id: crypto.randomUUID(), short_id: "jxpr001", title: "Shared", share_token: LINK } as any);
    await ctx.db.insert("share_redemptions", { conversation_id: conv, user_id: gus, token: LINK, created_at: now } as any);
    await ctx.db.insert("collab_grants", { conversation_id: conv, grantee_user_id: gus, owner_user_id: owner, status: "granted", created_at: now, updated_at: now } as any);
    return { owner, gus, conv };
  });
  const as = (u: any) => t.withIdentity({ subject: `${u}|session` });
  const asOwner = as(ids.owner);
  const add = (args: Record<string, unknown>) => asOwner.mutation(api.messages.addMessage, { conversation_id: ids.conv, ...args } as any);
  // The guest's direct send, then the daemon's echo of it as the owner's session.
  const guestSends = async (timestamp: number) => {
    const content: string = await t.run(async (ctx) => {
      await performSessionSend(ctx, ids.gus, { to: "jxpr001", body: "me too", direct: true });
      const row: any = (await ctx.db.query("pending_messages").collect()).find((p: any) => String(p.conversation_id) === String(ids.conv));
      expect(row.content).not.toContain(LOCAL);
      // A row stored before #602 named a nameless sender by the part of their address, and the public views scrub it.
      const legacy = row.content.replace(/from="[^"]*"/, `from="${LOCAL}"`);
      await ctx.db.patch(row._id, { content: legacy });
      return legacy;
    });
    await add({ role: "user", content, timestamp });
  };
  return { t, as, add, guestSends, ...ids };
}

async function reads(t: any, conv: any) {
  const a: any = await t.query(api.conversations.getConversation, { conversation_id: String(conv), share_token: LINK });
  const b: any = await t.query(api.conversations.getConversationPublic, { conversation_id: conv, share_token: LINK });
  const c: any = await t.query(api.conversations.getConversationWithMeta, { conversation_id: String(conv), share_token: LINK });
  return { all: [a, b.conversation, c.conversation ?? c], raw: [a, b, c] };
}

describe("a preview clipped from a row the first and last user row do not name", () => {
  test("a tool result is the newest user row: last_message_preview names no address", async () => {
    const { t, add, guestSends, conv } = await world();
    await add({ role: "user", content: "ship the fix", timestamp: 10 });
    await guestSends(20);
    await add({ role: "assistant", content: "", tool_calls: [{ id: "tu1", name: "Bash", input: "{}" }], timestamp: 30 });
    await add({ role: "user", content: "", tool_results: [{ tool_use_id: "tu1", content: "ok" }], timestamp: 40 });
    const stored: any = await t.run((ctx) => ctx.db.get(conv));
    expect(stored.last_message_preview).toContain(`from="${LOCAL}"`);
    const newest: any = (await t.run((ctx) => ctx.db.query("messages").collect())).find((m: any) => m.timestamp === 40);
    expect(newest).toMatchObject({ role: "user", content: "" });
    expect(newest.from_user_id).toBeUndefined();
    const { all, raw } = await reads(t, conv);
    for (const read of all) expect(read.last_message_preview).toContain(`from="${NEUTRAL}"`);
    expect(leaks(raw)).toBe(false);
  });

  test("a low-signal opener is skipped: first_prompt names no address", async () => {
    const { t, add, guestSends, conv } = await world();
    await add({ role: "user", content: "[Request interrupted by user]", timestamp: 10 });
    await guestSends(20);
    await add({ role: "assistant", content: "", tool_calls: [{ id: "tu1", name: "Bash", input: "{}" }], timestamp: 30 });
    await add({ role: "user", content: "", tool_results: [{ tool_use_id: "tu1", content: "ok" }], timestamp: 40 });
    const stored: any = await t.run((ctx) => ctx.db.get(conv));
    expect(stored.first_prompt).toContain(`from="${LOCAL}"`);
    const { all, raw } = await reads(t, conv);
    for (const read of all) expect(read.first_prompt).toContain(`from="${NEUTRAL}"`);
    expect(leaks(raw)).toBe(false);
  });

  test("a fork row's previews name no address, and its first divergent prompt carries none", async () => {
    const { t, as, add, guestSends, conv, gus, owner } = await world();
    await add({ role: "user", content: "ship the fix", timestamp: 10 });
    await guestSends(20);
    const fork = await t.run(async (ctx) => {
      const now = Date.now();
      const parent: any = await ctx.db.get(conv);
      const fork = await ctx.db.insert("conversations", {
        agent_type: "claude_code", started_at: now, updated_at: now, message_count: 0, status: "active", user_id: owner, team_id: parent.team_id,
        is_private: true, session_id: crypto.randomUUID(), short_id: "jxpr002", title: "Fork", share_token: FORK_LINK, forked_from: conv,
        skip_title_generation: true,
      } as any);
      await ctx.db.insert("share_redemptions", { conversation_id: fork, user_id: gus, token: FORK_LINK, created_at: now } as any);
      await ctx.db.insert("collab_grants", { conversation_id: fork, grantee_user_id: gus, owner_user_id: owner, status: "granted", created_at: now, updated_at: now } as any);
      return fork;
    });
    // The branch's own turns: the guest's send synced without a sender row, then a tool result.
    const addToFork = (args: Record<string, unknown>) => as(owner).mutation(api.messages.addMessage, { conversation_id: fork, ...args } as any);
    await addToFork({ role: "user", content: `<user-message from="${LOCAL}">me too</user-message>`, timestamp: Date.now() + 5 });
    await addToFork({ role: "user", content: "", tool_results: [{ tool_use_id: "tu1", content: "ok" }], timestamp: Date.now() + 6 });
    const stored: any = await t.run((ctx) => ctx.db.get(fork));
    expect(stored.last_message_preview).toContain(`from="${LOCAL}"`);
    const meta: any = await as(gus).query(api.conversations.getConversationWithMeta, { conversation_id: String(conv), share_token: LINK });
    const row = meta.fork_children.find((f: any) => f._id === fork);
    expect(row.last_message_preview).toContain(`from="${NEUTRAL}"`);
    expect(row.first_divergent_preview).toBe("me too");
    expect(leaks(meta)).toBe(false);
  });

  test("the team still reads both previews as stored", async () => {
    const { as, add, guestSends, owner, conv } = await world();
    await add({ role: "user", content: "[Request interrupted by user]", timestamp: 10 });
    await guestSends(20);
    await add({ role: "user", content: "", tool_results: [{ tool_use_id: "tu1", content: "ok" }], timestamp: 40 });
    const read: any = await as(owner).query(api.conversations.getConversation, { conversation_id: String(conv) });
    expect(read.first_prompt).toContain(`from="${LOCAL}"`);
    expect(read.last_message_preview).toContain(`from="${LOCAL}"`);
  });
});
