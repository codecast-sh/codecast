// A small world for the tests of #602's surfaces: a team with an admin, a viewer and a member who shows no name,
// a person outside every team, run once with the member's email shown and once hidden. A testkit (two dots), so
// the Convex bundler does not deploy it.
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

export const MIA = "mia.cole@example.dev";
export const ADA = "ada.admin@example.dev";
export const MAX = "max.viewer@example.dev";
export const OUT = "out.sider@example.dev";

/** `hide`: whether Mia (no name, no GitHub username) hides her address. Ada administers the team, Max is a member,
 *  Out is on another team, Cat has a GitHub username and no name. */
export async function hideWorld(hide: boolean) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Crew", invite_code: "CREW0001", created_at: 1 } as any);
    const other = await ctx.db.insert("teams", { name: "Else", invite_code: "ELSE0001", created_at: 1 } as any);
    const mia = await ctx.db.insert("users", { email: MIA, ...(hide ? { hide_email: true } : {}) } as any);
    const cat = await ctx.db.insert("users", { email: "cat@example.dev", github_username: "catgh", ...(hide ? { hide_email: true } : {}) } as any);
    const ada = await ctx.db.insert("users", { name: "Ada", email: ADA } as any);
    const max = await ctx.db.insert("users", { name: "Max", email: MAX } as any);
    const out = await ctx.db.insert("users", { name: "Out", email: OUT } as any);
    const join = (user_id: any, team_id: any, role: "admin" | "member") =>
      ctx.db.insert("team_memberships", { user_id, team_id, role, joined_at: 1, visibility: "full" } as any);
    for (const u of [mia, cat, max]) await join(u, team, "member");
    await join(ada, team, "admin");
    await join(out, other, "member");
    for (const u of [mia, cat, ada, max]) await ctx.db.patch(u, { team_id: team, active_team_id: team } as any);
    return { team, other, mia, cat, ada, max, out };
  });
  const as = (u: any) => t.withIdentity({ subject: `${u}|session` });
  return { t, as, ...ids };
}

/** What Mia's address reads as to a teammate: it, or nothing when she hides it. */
export const shownToTeammate = (hide: boolean) => (hide ? null : MIA);
/** What Mia is called to a teammate: her address when shown, the neutral word when hidden. */
export const calledByTeammate = (hide: boolean) => (hide ? "Teammate" : MIA);
