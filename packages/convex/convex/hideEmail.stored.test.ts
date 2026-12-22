// #602 round 4: text a function STORES or SENDS holds no address, whatever the person's setting is when it is written
// and when it is read. Each test shows the address, acts, hides it, then reads what was stored: nothing holds it.
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { joinTeam } from "./teams";
import { requestToJoin, setDiscoverable } from "./teamDiscovery";
import { pushContext } from "./slackSync";
import { ALICE, CHANNEL, context, call, messages } from "./slackSync.testkit";
import { sendMessage } from "./chat";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { notifySessionOwnershipChanged } from "./sessionAssignmentNotifications";
import { listSlackPeople } from "./slackSync";

const ADDRESS = "nameless.person@acme.dev";
const holds = (value: unknown) => JSON.stringify(value).toLowerCase().includes("nameless.person");

describe("a stored or sent text holds no address", () => {
  test("the joined notice of addTeamMember names a nameless member without their address", async () => {
    const TEAM = "team-1" as any;
    const NEW = "user-new" as any;
    const db = makeFakeDb({
      users: [
        { _id: "user-admin", name: "Admin", email: "admin@acme.dev", team_id: TEAM, role: "admin" },
        { _id: NEW, email: ADDRESS },
      ],
      teams: [{ _id: TEAM, name: "Team", invite_code: "CODE", created_at: 1 }],
      team_memberships: [{ _id: "m-admin", user_id: "user-admin", team_id: TEAM, role: "admin", joined_at: 1 }],
      team_invites: [], team_join_requests: [], directory_team_mappings: [], chat_reads: [], chat_channels: [],
      chat_channel_members: [], entity_subscriptions: [], notifications: [], push_outbox: [], thread_reads: [],
      pending_messages: [], daemon_commands: [], session_owners: [],
    });
    const scheduled: any[] = [];
    const ctx = {
      db,
      auth: { async getUserIdentity() { return { subject: `${NEW}|session` }; } },
      scheduler: { async runAfter(_d: number, _f: unknown, args: any) { scheduled.push(args); } },
    } as any;
    await (joinTeam as any)._handler(ctx, { invite_code: "CODE" });
    await db.patch(NEW, { hide_email: true }); // hides after acting
    const joined = scheduled.find((a) => a.event_type === "member_joined");
    expect(joined.title).toBe("Teammate joined Team");
    expect(holds(scheduled)).toBe(false);
  });

  test("the join request notice to the admins names a nameless requester without their address", async () => {
    const TEAM = "team-acme" as any;
    const ADMIN = "user-admin" as any;
    const REQ = "user-req" as any;
    const db = makeFakeDb({
      users: [
        { _id: ADMIN, name: "Ada", email: "ada@acme.dev", team_id: TEAM, role: "admin" },
        { _id: REQ, email: ADDRESS },
      ],
      authAccounts: [
        { _id: "acc-admin", userId: ADMIN, provider: "github", providerAccountId: "1" },
        { _id: "acc-req", userId: REQ, provider: "github", providerAccountId: "2" },
      ],
      teams: [{ _id: TEAM, name: "Acme", invite_code: "ACME1234", created_at: 1 }],
      team_memberships: [{ _id: "m-admin", user_id: ADMIN, team_id: TEAM, role: "admin", joined_at: 1 }],
      team_join_requests: [], work_email_codes: [], rate_limits: [], authority_events: [], notifications: [],
    });
    const scheduled: any[] = [];
    const ctxFor = (user: string) => ({
      db,
      auth: { async getUserIdentity() { return { subject: `${user}|session` }; } },
      scheduler: { async runAfter(_ms: number, _fn: any, args: any) { scheduled.push(args); } },
    }) as any;
    await (setDiscoverable as any)._handler(ctxFor(ADMIN), { team_id: TEAM, enabled: true });
    await (requestToJoin as any)._handler(ctxFor(REQ), { team_id: TEAM });
    await db.patch(REQ, { hide_email: true }); // hides after acting
    const notice = scheduled.find((a) => a.event_type === "team_join_request");
    expect(notice.message).toBe("Teammate asked to join Acme.");
    expect(holds(scheduled)).toBe(false);
  });

  test("the author of a Slack push is a nameless person's neutral label, never their address", async () => {
    const ctx = context(ALICE);
    await ctx.db.patch(ALICE, { name: undefined, github_username: undefined, email: ADDRESS });
    await call(sendMessage, ctx, { channel_id: CHANNEL, content: "hello there" });
    const row = messages(ctx).find((m: any) => m.content === "hello there");
    await ctx.db.patch(ALICE, { hide_email: true }); // hides after acting
    const push = await call(pushContext, ctx, { message_id: row._id });
    expect(push.author.name).toBe("Teammate");
    expect(holds(push.author)).toBe(false);
  });

  test("the ownership notice names the actor and the owners without an address, shown at the time and hidden after", async () => {
    const w = await hideWorld(false);
    const text = await w.t.run(async (ctx) => {
      const conversation = await ctx.db.insert("conversations", { user_id: w.max, team_id: w.team, title: "Fix", session_id: "s1", updated_at: 1, message_count: 1, status: "active" } as any);
      const change = { added: [w.mia], removed: [], owners: [{ user_id: String(w.mia), name: null, email: MIA }, { user_id: String(w.cat), name: null, email: "cat@example.dev" }] };
      await notifySessionOwnershipChanged(ctx, conversation, change as any, w.mia);
      await ctx.db.patch(w.mia, { hide_email: true });
      return (await ctx.db.query("notifications").collect()).map((n: any) => n.message);
    });
    expect(text.length).toBeGreaterThan(0);
    expect(JSON.stringify(text).toLowerCase()).not.toContain("mia.cole");
    expect(JSON.stringify(text)).not.toContain("cat@example");
    expect(text.join(" ")).toContain("Teammate");
    expect(text.join(" ")).toContain("catgh");
  });

  test("the Slack people list looks an address up only for a live person who is not linked", async () => {
    const w = await hideWorld(true);
    await w.t.run(async (ctx) => {
      await ctx.db.insert("slack_installations", { workspace_id: "W1", bot_user_id: "B1", bot_token: "t", team_id: w.team, installed_by_user_id: w.ada, created_at: 1, updated_at: 1 } as any);
      const row = (slack_user_id: string, email: string, more: object = {}) => ctx.db.insert("slack_users", { workspace_id: "W1", slack_user_id, name: slack_user_id, email, fetched_at: 1, ...more } as any);
      await row("ULIVE", "live@example.dev");
      await row("UBOT", "bot@example.dev", { is_bot: true });
      await row("UGONE", "gone@example.dev", { deleted: true });
      await row("ULINK", "linked@example.dev", { codecast_user_id: w.max, mapped_by: "email" });
    });
    const looked: string[] = [];
    const out: any = await w.t.withIdentity({ subject: `${w.max}|session` }).run(async (ctx) => {
      const spy = { ...ctx, db: new Proxy(ctx.db, { get(target: any, prop) {
        if (prop !== "query") return typeof target[prop] === "function" ? target[prop].bind(target) : target[prop];
        return (table: string) => {
          const q = target.query(table);
          return table !== "users" ? q : { withIndex: (name: string, f: any) => { f({ eq: (_: string, v: string) => looked.push(v) }); return q.withIndex(name, f); } };
        };
      } }) };
      return (listSlackPeople as any)._handler(spy, { team_id: w.team });
    });
    expect(out.people.map((p: any) => p.name).sort()).toEqual(["ULINK", "ULIVE"]);
    expect([...new Set(looked)]).toEqual(["live@example.dev"]);
  });
});
