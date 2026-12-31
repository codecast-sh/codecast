// Tagging a person into a session (sessionTags.ts): a send whose typed words
// name `@[Name @github]` tells that teammate, from any composer, and they can
// open the session and type into it. A teammate who cannot see a private
// session waits as a request beside the runner's composer until the runner
// brings them in; Revoke ends what the bring-in gave.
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

let sends = 0;
// A composer's send: the typed words ride as `typed` (composerChannel), as the web and phone composers send them.
// The tag runs as its own scheduled mutation right after the send (sessionTags.tagSent).
const settle = async (t: any) => { await new Promise((done) => setTimeout(done, 5)); await t.finishInProgressScheduledFunctions(); };
const send = async (t: any, user: string, session: string, text: string, typed: string | null = text) => {
  const res = await t.withIdentity({ subject: `${user}|session` }).mutation(api.dispatch.dispatch, { action: "sendMessage", args: [String(session), text, null, `c${++sends}`, null, typed] });
  await settle(t);
  return res;
};
const bring = (t: any, user: string, session: string, ids: string[]) =>
  t.withIdentity({ subject: `${user}|session` }).mutation(api.dispatch.dispatch, { action: "bringIntoSession", args: [String(session), ids] });
const requests = (t: any, user: string, session: string) => t.withIdentity({ subject: `${user}|session` }).query(api.collab.collabRequests, { conversation_id: String(session) });
const reads = (t: any, user: any, session: any) => t.run(async (ctx: any) => {
  const { checkConversationAccess } = await import("./privacy");
  return checkConversationAccess(ctx, user, await ctx.db.get(session));
});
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
    await send(t, ada, session, "@[Cy Ray @cyray] can you look at the retry path?");
    const notes = await told(t, cy);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ type: "mention", message: 'Ada tagged you into "Fix the cart"', conversation_id: session });
    const subs = await t.run(async (ctx: any) => ctx.db.query("entity_subscriptions").collect());
    expect(subs.some((s: any) => String(s.user_id) === String(cy) && s.entity_id === String(session))).toBe(true);
    expect(await typeable(t, cy, session)).toBe(true);
    expect(await told(t, ada)).toHaveLength(0);
    expect(await requests(t, ada, session)).toEqual([]);
  });

  test("on a private session: a request waits beside the runner's composer; bringing them in tells them, and Revoke ends reading and typing", async () => {
    const { t, ada, cy, session } = await world({ is_private: true });
    await send(t, ada, session, "@[Cy Ray @cyray] look");
    expect(await told(t, cy)).toHaveLength(0);
    expect(await typeable(t, cy, session)).toBe(false);
    const [ask] = await requests(t, ada, session);
    expect(ask).toMatchObject({ grantee_user_id: cy, status: "requested", tagged_by: String(ada), tagged_by_name: "Ada" });
    expect(await told(t, ada)).toHaveLength(0);

    const res = await bring(t, ada, session, [String(cy)]);
    expect(res.result ?? res).toMatchObject({ brought: [{ id: String(cy), name: "Cy Ray" }] });
    expect(await told(t, cy)).toHaveLength(1);
    expect((await told(t, cy))[0].message).toBe('Ada brought you into "Fix the cart"');
    expect(await typeable(t, cy, session)).toBe(true);
    expect(await reads(t, cy, session)).not.toBe("denied");

    await t.withIdentity({ subject: `${ada}|session` }).mutation(api.collab.revokeSendAccess, { grant_id: ask.grant_id });
    expect(await typeable(t, cy, session)).toBe(false);
    expect(await reads(t, cy, session)).toBe("denied");
  });

  test("a bring-in takes over a comment mention's read grant, so Revoke ends that reading too", async () => {
    const { t, ada, cy, session } = await world({ is_private: true });
    await t.run(async (ctx: any) => { await ctx.db.insert("conversation_read_grants", { conversation_id: session, user_id: cy, granted_by: ada, source: "mention", created_at: 1 }); });
    await bring(t, ada, session, [String(cy)]);
    const [grant] = await requests(t, ada, session);
    await t.withIdentity({ subject: `${ada}|session` }).mutation(api.collab.revokeSendAccess, { grant_id: grant.grant_id });
    expect(await reads(t, cy, session)).toBe("denied");
  });

  test("someone else's tag tells the runner, who alone can bring them in", async () => {
    const { t, ada, cy, dee, session } = await world({ is_private: true });
    await t.run(async (ctx: any) => { await ctx.db.insert("session_owners", { conversation_id: session, user_id: dee, added_by: ada, added_at: 1 }); });
    await send(t, dee, session, "@[Cy Ray @cyray] look");
    const [note] = await told(t, ada);
    expect(note).toMatchObject({ message: 'Dee tagged Cy Ray into "Fix the cart", who can\'t see it yet', conversation_id: session });
    expect(await requests(t, ada, session)).toMatchObject([{ grantee_user_id: cy, tagged_by: String(dee), tagged_by_name: "Dee", can_bring_in: true }]);
    // Whoever tagged them sees, where they sent it, that it waits on the runner; nobody else sees the request.
    expect(await requests(t, dee, session)).toMatchObject([{ grantee_user_id: cy, can_bring_in: false, runner_name: "Ada" }]);
    expect(await requests(t, cy, session)).toEqual([]);
    const refused = await bring(t, dee, session, [String(cy)]);
    expect(refused.result ?? refused).toMatchObject({ error: "Only the person running this session can bring people in" });
    expect(await typeable(t, cy, session)).toBe(false);
  });

  test("a send that names nobody schedules nothing", async () => {
    const { t, ada, session } = await world({ is_private: false, team_visibility: "full" });
    await t.withIdentity({ subject: `${ada}|session` }).mutation(api.dispatch.dispatch, { action: "sendMessage", args: [String(session), "ship it", null, "plain1", null, "ship it"] });
    const scheduled = await t.run(async (ctx: any) => ctx.db.system.query("_scheduled_functions").collect());
    expect(scheduled.filter((f: any) => f.name.includes("sessionTags"))).toEqual([]);
  });

  test("a teammate's send from the collaborator composer tags too", async () => {
    const { t, cy, dee, session } = await world({ is_private: false, team_visibility: "full" });
    const direct = async (body: string, typed?: string) => {
      await t.withIdentity({ subject: `${dee}|session` }).mutation(api.pendingMessages.sendSessionMessage, { to: String(session), body, direct: true, ...(typed ? { typed } : {}) });
      await settle(t);
    };
    await direct("@[Cy Ray @cyray] from a program");
    expect(await told(t, cy)).toHaveLength(0);
    await direct("@[Cy Ray @cyray] can you check this?", "@[Cy Ray @cyray] can you check this?");
    expect(await told(t, cy)).toMatchObject([{ type: "mention", message: 'Dee tagged you into "Fix the cart"' }]);
  });

  test("tagging the same person again asks the runner once, and a refusal stands", async () => {
    const { t, ada, cy, dee, session } = await world({ is_private: true });
    await t.run(async (ctx: any) => { await ctx.db.insert("session_owners", { conversation_id: session, user_id: dee, added_by: ada, added_at: 1 }); });
    await send(t, dee, session, "@[Cy Ray @cyray] look");
    await send(t, dee, session, "@[Cy Ray @cyray] look again");
    expect(await told(t, ada)).toHaveLength(1);
    const [grant] = await requests(t, ada, session);
    await t.withIdentity({ subject: `${ada}|session` }).mutation(api.collab.decideSendAccess, { grant_id: grant.grant_id, allow: false });
    await send(t, dee, session, "@[Cy Ray @cyray] please");
    expect(await told(t, ada)).toHaveLength(1);
    expect(await requests(t, ada, session)).toEqual([]);
    // Whoever tagged them learns the tag did not reach them; the runner's own tag reopens it.
    expect(await told(t, dee)).toMatchObject([{ message: 'Cy Ray can\'t see "Fix the cart": Ada turned down their access' }]);
    await send(t, ada, session, "@[Cy Ray @cyray] come look after all");
    expect(await requests(t, ada, session)).toMatchObject([{ grantee_user_id: cy, status: "requested", can_bring_in: true }]);
  });

  test("only a person's typed words tag, on the session's team, and never someone off it", async () => {
    const { t, ada, cy, out, session } = await world({ is_private: false, team_visibility: "full" });
    await send(t, ada, session, "@[Cy Ray @cyray] from a program", null);
    expect(await told(t, cy)).toHaveLength(0);
    await send(t, ada, session, "@out have a look");
    expect(await told(t, out)).toHaveLength(0);
    const personal = await t.run(async (ctx: any) => ctx.db.insert("conversations", { user_id: ada, owner_user_id: ada, title: "Mine", session_id: "s2", agent_type: "claude_code", status: "active", message_count: 1, started_at: 1, updated_at: 1 } as any));
    await send(t, ada, personal, "@[Cy Ray @cyray] look");
    expect(await told(t, cy)).toHaveLength(0);
    const refused = await bring(t, ada, personal, [String(cy)]);
    expect(refused.result ?? refused).toMatchObject({ error: "A personal session has no team to bring anyone into" });
  });

  test("a bring-in reaches only teammates on the session's team", async () => {
    const { t, ada, out, session } = await world({ is_private: true });
    const res = await bring(t, ada, session, [String(out)]);
    expect(res.result ?? res).toMatchObject({ brought: [] });
    expect(await typeable(t, out, session)).toBe(false);
  });
});

describe("someone brought in who then left the team", () => {
  const leave = (t: any, user: any) => t.run(async (ctx: any) => { for (const m of await ctx.db.query("team_memberships").collect()) if (m.user_id === user) await ctx.db.delete(m._id); });
  const openLink = (t: any, user: any, session: any) => t.run(async (ctx: any) => {
    await ctx.db.patch(session, { share_token: "tok" });
    await ctx.db.insert("share_redemptions", { conversation_id: session, user_id: user, token: "tok", created_at: 1 });
  });

  test("reads through the share link like anyone, and types again only once the runner approves them anew", async () => {
    const { t, ada, cy, session } = await world({ is_private: true });
    await bring(t, ada, session, [cy]);
    await openLink(t, cy, session);
    expect(await typeable(t, cy, session)).toBe(true);
    await leave(t, cy);
    expect(await reads(t, cy, session)).toBe("shared");
    expect(await typeable(t, cy, session)).toBe(false);
    const as = (user: any) => t.withIdentity({ subject: `${user}|session` } as any);
    expect(await as(cy).query(api.collab.mySendAccess, { conversation_id: String(session) })).toEqual({ level: "shared" });
    const asked: any = await as(cy).mutation(api.collab.requestSendAccess, { conversation_id: String(session) });
    expect(asked.level).toBe("requested");
    expect(await typeable(t, cy, session)).toBe(false);
    await as(ada).mutation(api.collab.decideSendAccess, { grant_id: asked.grant_id, allow: true });
    expect(await typeable(t, cy, session)).toBe(true);
  });
});
