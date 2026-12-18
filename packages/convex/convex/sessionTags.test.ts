// Tagging a person into a session (sessionTags.ts): the composer's
// `@[Name @github]` tells that teammate, who can then open the session and type
// into it. A teammate who cannot see a private session is not told until an
// owner brings them in; anyone else's tag of them is only reported back.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import { sessionTagRefs, taggedPeople } from "@codecast/shared/contracts/sessionTags";

setDefaultTimeout(60_000);

async function world(conv: Record<string, unknown>) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada", github_username: "ada" } as any);
    const cy = await ctx.db.insert("users", { name: "Cy Ray", github_username: "cyray" } as any);
    const dee = await ctx.db.insert("users", { name: "Dee" } as any);
    const out = await ctx.db.insert("users", { name: "Out", github_username: "out" } as any);
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: 1 } as any);
    for (const u of [ada, cy, dee]) await ctx.db.insert("team_memberships", { user_id: u, team_id: acme, role: "member", joined_at: 1 } as any);
    const session = await ctx.db.insert("conversations", {
      user_id: ada, owner_user_id: ada, team_id: acme, title: "Fix the cart", session_id: "s1", agent_type: "claude_code",
      status: "active", message_count: 3, started_at: 1, updated_at: 1, ...conv,
    } as any);
    return { ada, cy, dee, out, acme, session };
  });
  return { t, ...ids };
}

const tag = (t: any, user: string, args: unknown[]) =>
  t.withIdentity({ subject: `${user}|session` }).mutation(api.dispatch.dispatch, { action: "tagIntoSession", args });
const told = (t: any, user: string) => t.run(async (ctx: any) => (await ctx.db.query("notifications").collect()).filter((n: any) => String(n.recipient_user_id) === String(user)));
const typeable = (t: any, user: any, session: any) => t.run(async (ctx: any) => {
  const { canSendProductMessage } = await import("./pendingMessages");
  return canSendProductMessage(ctx, user, await ctx.db.get(session));
});

describe("what a session's words tag", () => {
  test("the picker's refs and a typed handle, never a file, an email or a session ref", () => {
    expect(sessionTagRefs("@[Cy Ray @cyray] and @dee-2, see @index.ts, a@b.co, @[Fix it jx7abcd], @[Dee]")).toEqual({ handles: ["cyray", "dee-2"], names: ["Fix it jx7abcd", "Dee"] });
    const people = [{ _id: "1", name: "Cy Ray", github_username: "CyRay" }, { _id: "2", name: "Dee" }, { _id: "3", name: "Bot", github_username: "bot", is_bot: true }];
    expect(taggedPeople("hey @cyray @bot and @[Dee]", people, "2").map((p) => p._id)).toEqual(["1"]);
  });

  test("a name tags only the one teammate it names, and a name the picker shortened still finds them", () => {
    const long = "Bartholomew Alexander Fitzgerald-Smythe";
    const people = [{ _id: "1", name: "Sam" }, { _id: "2", name: "Sam" }, { _id: "3", name: long }];
    expect(taggedPeople("@[Sam] look", people)).toEqual([]);
    expect(taggedPeople(`@[${long.slice(0, 30)}...] look`, people).map((p) => p._id)).toEqual(["3"]);
  });
});

describe("tagging a teammate into a session", () => {
  test("on a team session: they are told, follow it, and can already type", async () => {
    const { t, ada, cy, session } = await world({ is_private: false, team_visibility: "full" });
    const res = await tag(t, ada, [String(session), "@[Cy Ray @cyray] can you look at the retry path?", []]);
    expect(res.result ?? res).toMatchObject({ tagged: [{ id: String(cy), name: "Cy Ray" }], need_access: [] });
    const notes = await told(t, cy);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ type: "mention", message: 'Ada tagged you into "Fix the cart"', conversation_id: session });
    const subs = await t.run(async (ctx: any) => ctx.db.query("entity_subscriptions").collect());
    expect(subs.some((s: any) => String(s.user_id) === String(cy) && s.entity_id === String(session))).toBe(true);
    expect(await typeable(t, cy, session)).toBe(true);
    expect(await told(t, ada)).toHaveLength(0);
  });

  test("on a private session: not told until an owner brings them in, then they can read and type", async () => {
    const { t, ada, cy, session } = await world({ is_private: true });
    const asked = await tag(t, ada, [String(session), "@[Cy Ray @cyray] look", []]);
    expect(asked.result ?? asked).toMatchObject({ tagged: [], need_access: [{ id: String(cy) }], can_bring_in: true });
    expect(await told(t, cy)).toHaveLength(0);
    expect(await typeable(t, cy, session)).toBe(false);
    const brought = await tag(t, ada, [String(session), "@[Cy Ray @cyray] look", [String(cy)]]);
    expect(brought.result ?? brought).toMatchObject({ tagged: [{ id: String(cy) }], need_access: [] });
    expect(await told(t, cy)).toHaveLength(1);
    expect(await typeable(t, cy, session)).toBe(true);
    // Revoke beside the owner's composer ends reading as well as typing.
    const grant = await t.run(async (ctx: any) => (await ctx.db.query("collab_grants").collect()).find((g: any) => String(g.grantee_user_id) === String(cy)));
    await t.withIdentity({ subject: `${ada}|session` }).mutation(api.collab.revokeSendAccess, { grant_id: grant._id });
    expect(await typeable(t, cy, session)).toBe(false);
    const reads = await t.run(async (ctx: any) => {
      const { checkConversationAccess } = await import("./privacy");
      return checkConversationAccess(ctx, cy, await ctx.db.get(session));
    });
    expect(reads).toBe("denied");
  });

  test("a co-owner, who has no Revoke, cannot bring anyone in", async () => {
    const { t, ada, cy, dee, session } = await world({ is_private: true });
    await t.run(async (ctx: any) => { await ctx.db.insert("session_owners", { conversation_id: session, user_id: dee, added_by: ada, added_at: 1 }); });
    const res = await tag(t, dee, [String(session), "@[Cy Ray @cyray] look", [String(cy)]]);
    expect(res.result ?? res).toMatchObject({ tagged: [], need_access: [{ id: String(cy) }], can_bring_in: false, bring_in_blocked: "not_owner" });
    expect(await typeable(t, cy, session)).toBe(false);
  });

  test("a bring-in tells only the people it names: the rest were told by the first tag", async () => {
    const { t, ada, cy, dee, session } = await world({ is_private: true });
    await t.run(async (ctx: any) => { await ctx.db.insert("session_owners", { conversation_id: session, user_id: dee, added_by: ada, added_at: 1 }); });
    const first = await tag(t, ada, [String(session), "@[Cy Ray @cyray] @[Dee]", []]);
    expect(first.result ?? first).toMatchObject({ tagged: [{ id: String(dee) }], need_access: [{ id: String(cy) }] });
    await tag(t, ada, [String(session), "@[Cy Ray @cyray] @[Dee]", [String(cy)]]);
    expect(await told(t, dee)).toHaveLength(1);
    expect(await told(t, cy)).toHaveLength(1);
  });

  test("someone who is not an owner cannot bring anyone in, and a non-teammate is never reached", async () => {
    const { t, ada, cy, dee, out, session } = await world({ is_private: true });
    await t.run(async (ctx: any) => {
      await ctx.db.insert("collab_grants", { conversation_id: session, grantee_user_id: cy, owner_user_id: ada, status: "granted", created_at: 1, updated_at: 1 });
      await ctx.db.insert("conversation_read_grants", { conversation_id: session, user_id: cy, granted_by: ada, source: "mention", created_at: 1 });
    });
    const res = await tag(t, cy, [String(session), "@[Dee] and @out", [String(dee), String(out)]]);
    expect(res.result ?? res).toMatchObject({ tagged: [], need_access: [{ id: String(dee) }], can_bring_in: false });
    expect(await typeable(t, dee, session)).toBe(false);
    expect(await told(t, out)).toHaveLength(0);
  });

  test("someone who cannot send into the session tags nobody", async () => {
    const { t, cy, out, session } = await world({ is_private: true });
    const res = await tag(t, out, [String(session), "@[Cy Ray @cyray]", [String(cy)]]);
    expect(res.result ?? res).toMatchObject({ error: "You cannot send into this session" });
    expect(await told(t, cy)).toHaveLength(0);
  });
});
