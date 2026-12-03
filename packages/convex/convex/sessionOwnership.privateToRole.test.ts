// ct-105153: on /org someone dropped a session private to them onto a role the
// team can read. reparentSessionCore refused it, as it should, but with a plain
// Error, which production Convex hides: the person saw "Server Error" and the
// refusal was reported as a server failure. The refusal must reach the client
// as a ConvexError whose data carries the readable reason (naming the role),
// and the session must stay where it was.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import { ConvexError } from "convex/values";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { performCreateRole } from "./orgRoles";

setDefaultTimeout(60_000);
const api = anyApi as any;

async function seed() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const alex = await ctx.db.insert("users", { name: "Alexander Green", email: "alex@x.co" } as any);
    const adrian = await ctx.db.insert("users", { name: "Adrian", email: "adrian@x.co" } as any);
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: 1, features: { session_owners: true, org: true } } as any);
    for (const u of [alex, adrian]) await ctx.db.insert("team_memberships", { user_id: u, team_id: acme, role: u === alex ? "admin" : "member", joined_at: 1, visibility: "full" } as any);
    const secret = await ctx.db.insert("conversations", {
      user_id: alex, team_id: acme, status: "active", started_at: 1, updated_at: Date.now(), message_count: 3, agent_type: "claude_code",
      is_private: true, team_visibility: "private", auto_shared: false,
      title: "Private notes", session_id: "sess-secret", short_id: "jxsecrt",
    } as any);
    return { alex, adrian, acme, secret };
  });
  const role = await t.run((ctx) => performCreateRole(ctx as any, ids.alex, { name: "Head of Hackathon", handle: "head-of-hackathon", team_id: ids.acme }));
  const dispatch = (action: string, args: unknown[]) =>
    t.withIdentity({ subject: `${ids.alex}|test` }).mutation(api.dispatch.dispatch, { action, args });
  return { t, ...ids, role, dispatch };
}

describe("a private session dropped onto a team-readable role", () => {
  test("is refused with a ConvexError carrying the readable reason, and nothing moves", async () => {
    const s = await seed();
    const before = await s.t.run((ctx) => ctx.db.get(s.secret));
    let caught: unknown;
    try {
      await s.dispatch("reparentOrgSession", [String(s.secret), { kind: "role", role_id: String(s.role._id) }]);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();
    // Production strips a plain Error's message to "Server Error"; only a
    // ConvexError's data reaches the person who dropped the card.
    expect(caught).toBeInstanceOf(ConvexError);
    const data = (caught as ConvexError<any>).data;
    const reason = typeof data === "string" ? data : String(data?.message ?? "");
    expect(reason).toContain("private to you");
    expect(reason).toContain("@head-of-hackathon");
    const after = await s.t.run((ctx) => ctx.db.get(s.secret));
    expect((after as any).org_role_id).toEqual((before as any).org_role_id);
    expect((after as any).parent_conversation_id).toEqual((before as any).parent_conversation_id);
  });
});
