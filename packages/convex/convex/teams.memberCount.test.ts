// A team's member count is its people. A role's bot, an anchor and a Slack
// shadow hold memberships too: counted, they made a full team of 2 read
// "7 members" on the invite page that refused the join (ct-120072).
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { countSeats } from "./lib/teamSeats";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

async function teamOf(people: number, bots: number) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", discoverable_domain: "acme.test", created_at: 1 });
    const users: Id<"users">[] = [];
    for (let i = 0; i < people + bots; i++) {
      const user = await ctx.db.insert("users", i < people ? { name: `P${i}`, email: `p${i}@acme.test` } : { name: `Bot${i}`, is_bot: true });
      await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "member", joined_at: i });
      users.push(user);
    }
    const coworker = await ctx.db.insert("users", { name: "New", email: "new@acme.test", emailVerificationTime: 1 });
    return { team, person: users[0], coworker };
  });
  return { t, ...ids };
}

test.each([[2, 5, 2], [1, 3, 1], [3, 0, 3]])("%i people and %i bots count as %i members everywhere", async (people, bots, shown) => {
  const { t, team, person, coworker } = await teamOf(people, bots);
  const me = t.withIdentity({ subject: person });

  expect((await t.query(api.teams.getTeamByInviteCode, { invite_code: "ACME1234" }))?.memberCount).toBe(shown);
  expect((await me.query(api.teams.getUserTeams, {})).map((row) => row?.member_count)).toEqual([shown]);
  expect((await me.query(api.teams.getActiveTeamContext, { team_id: team }))?.memberCount).toBe(shown);
  const found = await t.withIdentity({ subject: coworker }).query(api.teamDiscovery.teamsForMyDomain, {});
  expect(found?.teams.map((row) => row.member_count)).toEqual([shown]);
  // The seat limit judges the same people the pages show.
  expect(await t.run(async (ctx) => (await countSeats(ctx, (await ctx.db.get(team))!)).members)).toBe(shown);
});
