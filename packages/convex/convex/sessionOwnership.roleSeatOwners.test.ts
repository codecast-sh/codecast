// ct-111637: a role's own (standing) session belongs to whoever the role
// reports to, so the server refuses every owner change on it. The owners read
// must say so: while it answers can_edit: true, the web offers the owners menu
// and "Take it over", the dispatch is refused, and the person meets
// "Server Error" (eg-6371).
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);
const api = anyApi as any;

async function seed() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana", email: "ana@x.co" } as any);
    const cat = await ctx.db.insert("users", { name: "Cat", email: "cat@x.co" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, features: { session_owners: true } } as any);
    for (const u of [ana, cat]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1 } as any);
    const role = await ctx.db.insert("org_roles", { short_id: "or-1", scope_type: "team", team_id: team, host_user_id: ana, name: "Head of Infrastructure", handle: "infra", status: "active", created_at: 1, updated_at: 1 } as any);
    const seat = await ctx.db.insert("conversations", { user_id: ana, team_id: team, title: "Head of Infrastructure", status: "active", started_at: 1, updated_at: 1, message_count: 0, agent_type: "claude_code", session_id: "sess-seat", short_id: "jxseat1", is_private: false, team_visibility: "full", auto_shared: true, standing_role_id: role } as any);
    return { ana, cat, seat };
  });
  const as = (u: string) => t.withIdentity({ subject: `${u}|test` });
  return { t, ...ids, as };
}

test("a role's own session: the owners read does not offer the change the server refuses", async () => {
  const { ana, cat, seat, as } = await seed();
  const dispatch = (action: string, args: unknown[]) => as(String(ana)).mutation(api.dispatch.dispatch, { action, args });

  // The server refuses an owner change on the role's own session (unchanged).
  await expect(dispatch("applySessionOwners", [String(seat), { add: [String(cat)] }, null])).rejects.toThrow(/own session/);

  // So the read the web builds its owners menu and "Take it over" from must not say the viewer may edit.
  const read = await as(String(ana)).query(api.sessionOwnership.listOwners, { session_id: String(seat) });
  expect(read).not.toBeNull();
  expect(read.session_owners).toBe(true);
  expect(read.can_edit).toBe(false);
});
